// Local OpenAI-compatible HTTP endpoint backed by Mistral Vibe over ACP.
// Vibe's tool calls are intercepted inside ACP and re-emitted as OpenAI tool_calls,
// so pi (the harness) executes them and sends tool results back on the next turn.
// Register in ~/.pi/agent/models.json as an "openai-completions" provider with
// baseUrl http://127.0.0.1:8787/v1 and select with `pi --model vibe/<id>`.

import http from 'node:http';
import crypto from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import {
  DEFAULT_HOST,
  DEFAULT_MODEL,
  DEFAULT_PORT,
  VERSION,
  applySessionConfig,
  clearPidFile,
  defaultUsageLog,
  recordUsage,
  resolveAcpExe,
  spawnAcp,
  writePidFile,
} from './pibop-shared.mjs';
import {
  bearerMatches,
  resolveAdminToken,
  resolveClientToken,
  resolveMistralKey,
  secretsFile,
  secretsRevision,
} from './pibop-secrets.mjs';
import { handleAdmin } from './pibop-admin.mjs';
import {
  fallbackModelCatalog,
  loadModelCatalog,
  parseModelCatalog,
} from './pibop-catalog.mjs';

const HOST = process.env.VIBE_MODEL_HOST || DEFAULT_HOST;
const PORT = Number(process.env.VIBE_MODEL_PORT || DEFAULT_PORT);
const ACP_EXE = resolveAcpExe();
const DEFAULT_CWD = process.env.VIBE_BRIDGE_CWD || process.cwd();
const USAGE_LOG = defaultUsageLog();
const CLIENT_INFO = { name: 'pibop-model-bridge', version: VERSION };
const SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_BODY_BYTES = 20 * 1024 * 1024;
// Bearer auth on /v1/*: on by default; disable with PIBOP_MODEL_AUTH=off.
const MODEL_AUTH_ENABLED = !/^(off|0|false|none)$/i.test(process.env.PIBOP_MODEL_AUTH || '');

// Materialize the admin + client tokens on boot so the interface works out of the box
// and the model endpoint is protected by a token that only lives in the secrets file.
resolveAdminToken();
resolveClientToken();

// The advertised catalog starts static and is refreshed from ACP (five-minute TTL) when
// /v1/models is asked and whenever a session opens.
const CATALOG_TTL_MS = 5 * 60 * 1000;

let modelCatalog = fallbackModelCatalog();
let catalogFetchedAt = 0;
let catalogPromise = null;

const log = (...a) => process.stderr.write('[pibop] ' + a.join(' ') + '\n');

// Serialize turns: `turn` and the ACP session map are shared mutable state.
let queue = Promise.resolve();
function serialized(fn) {
  const next = queue.then(fn, fn);
  queue = next.catch(() => {});
  return next;
}

// ---------------------------------------------------------------- ACP client

let acp = null;
let acpBuf = '';
let acpDecoder = new StringDecoder('utf8');
let acpId = 0;
let initialized = false;
let initPromise = null;
const pending = new Map();

// conversation key -> { sid, consumed, lastHash, updatedAt }
const sessions = new Map();
// sid -> Map(toolCallId -> record)
const toolRecords = new Map();
// per-request turn state
let turn = {
  sid: null,
  declared: new Set(),
  delta: () => {},
  reasoningDelta: () => {},
  forwarded: new Set(),
  records: new Map(),
};

function resetAcpState(reason) {
  acp = null;
  acpBuf = '';
  acpDecoder = new StringDecoder('utf8');
  initialized = false;
  initPromise = null;
  for (const e of pending.values()) {
    clearTimeout(e.timer);
    e.reject(new Error(reason));
  }
  pending.clear();
  sessions.clear();
  toolRecords.clear();
}

function restartAcp(reason) {
  const child = acp;
  resetAcpState(reason);
  if (child) {
    try {
      child.kill();
    } catch {}
  }
}

let acpRevision = '';

function ensureAcp() {
  // A key written through /admin bumps the secrets file: drop the old ACP child so the
  // next request spawns it with the new MISTRAL_API_KEY.
  const rev = secretsRevision();
  if (acp && rev !== acpRevision) {
    log('secrets changed; restarting vibe-acp');
    restartAcp('secrets changed');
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
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        continue;
      }
      if (m.method === 'session/update') {
        handleUpdate(m.params || {});
      } else if (m.method === 'session/request_permission' && m.id !== undefined) {
        handlePermission(child, m);
      } else if (m.id !== undefined && pending.has(m.id)) {
        const e = pending.get(m.id);
        clearTimeout(e.timer);
        pending.delete(m.id);
        if (m.error) e.reject(new Error(m.error.message || JSON.stringify(m.error)));
        else e.resolve(m.result || {});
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

function handleUpdate(params) {
  const sid = params.sessionId;
  if (turn.sid && sid && sid !== turn.sid) return;
  const u = params.update || {};
  if (u.sessionUpdate === 'agent_message_chunk' && typeof u.content?.text === 'string' && u.content.text) {
    turn.delta(u.content.text);
  } else if (u.sessionUpdate === 'agent_thought_chunk' && typeof u.content?.text === 'string' && u.content.text) {
    turn.reasoningDelta(u.content.text);
  } else if (u.sessionUpdate === 'tool_call') {
    const record = {
      toolCallId: u.toolCallId,
      toolName: u._meta?.tool_name || u.kind || 'unknown',
      kind: u.kind,
      title: u.title || '',
      rawInput: u.rawInput || {},
    };
    turn.records.set(u.toolCallId, record);
    if (sid) {
      if (!toolRecords.has(sid)) toolRecords.set(sid, new Map());
      toolRecords.get(sid).set(u.toolCallId, record);
    }
  }
}

function handlePermission(child, msg) {
  const id = msg.params?.toolCall?.toolCallId;
  const record = turn.records.get(id);
  const mapped = record ? mapTool(record) : null;
  const canForward = mapped && turn.declared.has(mapped.name);
  if (canForward) {
    turn.forwarded.add(id);
    log('forwarding tool call', record.toolName, '->', mapped.name);
    respondPermission(child, msg, 'reject_once');
  } else {
    // No pi equivalent: let Vibe run its own tool natively.
    respondPermission(child, msg, 'allow_once');
  }
}

function respondPermission(child, msg, optionId) {
  if (!child.stdin || child.stdin.destroyed) return;
  const options = msg.params?.options || [];
  const option =
    options.find((o) => o.optionId === optionId) ||
    options.find((o) => /deny|reject/i.test(o.name || '') && optionId === 'reject_once') ||
    options[0];
  child.stdin.write(
    JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } },
    }) + '\n',
  );
}

function acpRequest(method, params = {}, timeoutMs = 600000) {
  const proc = ensureAcp();
  const id = ++acpId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error('ACP timeout: ' + method));
      }
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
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

async function sweepExpiredSessions(now = Date.now()) {
  for (const [key, session] of sessions.entries()) {
    if (now - session.updatedAt > SESSION_TTL_MS) {
      sessions.delete(key);
      toolRecords.delete(session.sid);
      try {
        await acpRequest('session/close', { sessionId: session.sid }, 15000);
      } catch {}
    }
  }
}

// ---------------------------------------------------------------- tool mapping

function stripUndefined(obj) {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
}

function mapTool(record) {
  const name = record.toolName;
  const input = record.rawInput || {};
  const filePath = input.filePath ?? input.file_path ?? input.path ?? '';

  if (name === 'read_file' || name === 'read' || record.kind === 'read') {
    return {
      name: 'read',
      arguments: stripUndefined({ path: filePath, offset: input.offset, limit: input.limit }),
    };
  }
  if (name === 'write_file' || name === 'write' || (record.kind === 'edit' && input.content !== undefined)) {
    return {
      name: 'write',
      arguments: { path: filePath, content: input.content ?? '' },
    };
  }
  if (name === 'edit_file' || name === 'edit' || name === 'str_replace' || name === 'search_replace') {
    return {
      name: 'edit',
      arguments: {
        path: filePath,
        oldText: input.oldText ?? input.old_string ?? input.old_str ?? '',
        newText: input.newText ?? input.new_string ?? input.new_str ?? '',
      },
    };
  }
  if (name === 'bash' || name === 'shell' || record.kind === 'execute') {
    return { name: 'bash', arguments: { command: input.command ?? '' } };
  }
  if (name === 'grep' || name === 'search_grep' || name === 'ripgrep') {
    return {
      name: 'grep',
      arguments: stripUndefined({ pattern: input.pattern ?? input.query ?? '', path: input.path ?? input.dir }),
    };
  }
  if (name === 'find' || name === 'glob' || name === 'find_files') {
    return {
      name: 'find',
      arguments: stripUndefined({ pattern: input.pattern ?? input.glob ?? '*', path: input.path ?? input.dir }),
    };
  }
  if (name === 'ls' || name === 'list_dir' || name === 'list_directory') {
    return {
      name: 'ls',
      arguments: stripUndefined({ path: input.path ?? input.dir }),
    };
  }
  return { name, arguments: input };
}

function hashText(text) {
  return crypto.createHash('sha256').update(text || 'empty').digest('hex').slice(0, 16);
}

function conversationKey(messages) {
  const sys = (messages || []).find((m) => m.role === 'system' || m.role === 'developer');
  const firstUser = (messages || []).find((m) => m.role === 'user');
  const seed = contentText(sys?.content).slice(0, 200) + '\0' + contentText(firstUser?.content).slice(0, 500);
  return hashText(seed);
}

function messageSignature(msg) {
  if (!msg) return '';
  return hashText(`${msg.role || ''}\0${contentText(msg.content).slice(0, 300)}\0${msg.tool_call_id || ''}`);
}

// ---------------------------------------------------------------- translation

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (part?.type === 'text' && typeof part.text === 'string') return part.text;
      if (part?.type === 'image_url') return '[image omitted]';
      return '';
    })
    .join('\n');
}

function serializeMessages(messages, toolPrefix = '') {
  const out = [];
  if (toolPrefix) out.push(toolPrefix);
  for (const m of messages || []) {
    let role = m.role || 'user';
    if (role === 'developer') role = 'system';
    if (role === 'tool') {
      const text = contentText(m.content);
      out.push(`[tool result id=${m.tool_call_id || ''}] ${text.slice(0, 12000)}`);
      continue;
    }
    if (role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      out.push(`[assistant tool calls] ${m.tool_calls.map((c) => c.function?.name || '').join(', ')}`);
    }
    const text = contentText(m.content);
    if (text) out.push(`[${role}] ${text}`);
  }
  return out.join('\n\n');
}

function updateModelCatalog(configOptions) {
  const discovered = parseModelCatalog(configOptions);
  if (discovered.source === 'acp') {
    modelCatalog = discovered;
    catalogFetchedAt = Date.now();
  }
  return modelCatalog;
}

async function getModelCatalog() {
  if (catalogPromise) return catalogPromise;
  if (catalogFetchedAt && Date.now() - catalogFetchedAt < CATALOG_TTL_MS) return modelCatalog;

  catalogPromise = (async () => {
    const discovered = await loadModelCatalog({ acpExe: ACP_EXE, cwd: DEFAULT_CWD });
    if (discovered.error) log('catalog discovery failed:', discovered.error);
    // Never replace a working dynamic catalog with the static fallback just
    // because a later refresh failed.
    if (discovered.source === 'acp' || modelCatalog.source !== 'acp') {
      modelCatalog = discovered;
    }
    catalogFetchedAt = Date.now();
    return modelCatalog;
  })().finally(() => {
    catalogPromise = null;
  });
  return catalogPromise;
}

function pickModel(requested, catalog = modelCatalog) {
  if (!requested || !String(requested).trim()) return catalog.defaultModel || DEFAULT_MODEL;
  return String(requested).trim().replace(/^vibe\//, '');
}

// ---------------------------------------------------------------- completion

async function runCompletion(body, onDelta, onReasoningDelta) {
  const catalog = await getModelCatalog();
  await acpInit();
  const now = Date.now();
  await sweepExpiredSessions(now);

  const model = pickModel(body.model, catalog);
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const key = conversationKey(messages);

  let session = sessions.get(key);
  // If history shrank, restarted, or diverged from the consumed prefix, open a fresh ACP session.
  if (session) {
    const prefixStillMatches =
      messages.length > session.consumed &&
      messageSignature(messages[session.consumed - 1]) === session.lastHash;
    if (!prefixStillMatches) {
      sessions.delete(key);
      toolRecords.delete(session.sid);
      try {
        await acpRequest('session/close', { sessionId: session.sid }, 15000);
      } catch {}
      session = null;
    }
  }

  turn = {
    sid: null,
    declared: new Set((body.tools || []).map((t) => t.function?.name || t.name).filter(Boolean)),
    delta: onDelta,
    reasoningDelta: onReasoningDelta,
    forwarded: new Set(),
    records: new Map(),
  };

  let prompt;
  if (!session) {
    const cwd = typeof body.vibe_cwd === 'string' && body.vibe_cwd ? body.vibe_cwd : DEFAULT_CWD;
    const nw = await acpRequest('session/new', { cwd, mcpServers: [] }, 60000);
    updateModelCatalog(nw.configOptions);
    const sid = nw.sessionId;
    session = {
      sid,
      consumed: messages.length,
      lastHash: messageSignature(messages[messages.length - 1]),
      updatedAt: now,
    };
    sessions.set(key, session);
    prompt = serializeMessages(messages);
  } else {
    const fresh = messages.slice(session.consumed);
    const hasToolResult = fresh.some((m) => m.role === 'tool');
    prompt = serializeMessages(
      fresh,
      hasToolResult
        ? 'The tool calls you requested were executed by the harness. Use the results below to continue.'
        : '',
    );
    session.consumed = messages.length;
    session.lastHash = messageSignature(messages[messages.length - 1]);
    if (!prompt.trim()) prompt = '(continue)';
  }
  session.updatedAt = now;
  turn.sid = session.sid;

  // Re-apply on every turn: a reused session may be switching model/thinking. A model Vibe
  // will not run fails the request instead of quietly answering with another one.
  try {
    await applySessionConfig(acpRequest, session.sid, {
      model,
      thinking: body.reasoning_effort ?? body.thinking,
      mode: 'ask',
    });
  } catch (e) {
    sessions.delete(key);
    toolRecords.delete(session.sid);
    throw e;
  }

  const result = await acpRequest(
    'session/prompt',
    {
      sessionId: session.sid,
      prompt: [{ type: 'text', text: prompt }],
    },
    600000,
  );

  recordUsage({
    usageLog: USAGE_LOG,
    sessionId: session.sid,
    prompt,
    usage: result.usage || {},
    surface: 'openai-model-tools',
    log,
  });

  const forwarded = [...turn.forwarded]
    .map((id) => turn.records.get(id))
    .filter(Boolean)
    .map((record, i) => {
      const mapped = mapTool(record);
      return {
        id: record.toolCallId || 'call_' + i,
        type: 'function',
        function: { name: mapped.name, arguments: JSON.stringify(mapped.arguments) },
      };
    });

  return {
    sid: session.sid,
    toolCalls: forwarded,
    stopReason: result.stopReason || 'stop',
    usage: result.usage || {},
  };
}

// ---------------------------------------------------------------- HTTP server

const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type, authorization',
};

function json(res, status, obj) {
  if (res.writableEnded) return;
  const payload = JSON.stringify(obj);
  res.writeHead(status, {
    ...CORS_HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function sseChunk(id, model, delta, finishReason = null, usage = null) {
  const chunk = {
    id,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta: delta || {}, finish_reason: finishReason }],
  };
  if (usage) chunk.usage = usage;
  return 'data: ' + JSON.stringify(chunk) + '\n\n';
}

function safeWrite(res, chunk) {
  if (!res.writableEnded && !res.destroyed) {
    res.write(chunk);
  }
}

async function readJsonBody(req) {
  const parts = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      const err = new Error('request body too large');
      err.status = 413;
      throw err;
    }
    parts.push(chunk);
  }
  const raw = Buffer.concat(parts).toString('utf8');
  try {
    return JSON.parse(raw || '{}');
  } catch {
    const err = new Error('invalid JSON');
    err.status = 400;
    throw err;
  }
}

async function handleChat(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    return json(res, err.status || 400, {
      error: { message: err.message, type: 'invalid_request_error' },
    });
  }

  const catalog = await getModelCatalog();
  const id = 'chatcmpl-' + crypto.randomUUID().slice(0, 12);
  const model = pickModel(body.model, catalog);
  const streaming = body.stream === true;
  log(
    `request model=${model} messages=${body.messages?.length || 0} tools=${body.tools?.length || 0} stream=${streaming}`,
  );

  let text = '';
  let reasoning = '';
  if (streaming) {
    res.writeHead(200, {
      ...CORS_HEADERS,
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
    });
    safeWrite(res, sseChunk(id, model, { role: 'assistant', content: '' }));
  }
  const onDelta = (t) => {
    text += t;
    if (streaming) safeWrite(res, sseChunk(id, model, { content: t }));
  };
  const onReasoningDelta = (t) => {
    reasoning += t;
    if (streaming) safeWrite(res, sseChunk(id, model, { reasoning_content: t }));
  };

  try {
    const result = await serialized(() => runCompletion(body, onDelta, onReasoningDelta));
    const usage = {
      prompt_tokens: result.usage.inputTokens ?? 0,
      completion_tokens: result.usage.outputTokens ?? 0,
      total_tokens: result.usage.totalTokens ?? 0,
    };
    if (result.usage.cachedReadTokens) {
      usage.prompt_tokens_details = { cached_tokens: result.usage.cachedReadTokens };
    }
    const hasTools = result.toolCalls.length > 0;

    if (streaming) {
      if (hasTools) {
        safeWrite(
          res,
          sseChunk(id, model, { tool_calls: result.toolCalls.map((c, i) => ({ index: i, ...c })) }),
        );
        safeWrite(res, sseChunk(id, model, {}, 'tool_calls'));
      } else {
        safeWrite(res, sseChunk(id, model, {}, 'stop'));
      }
      if (body.stream_options?.include_usage) safeWrite(res, sseChunk(id, model, {}, null, usage));
      safeWrite(res, 'data: [DONE]\n\n');
      if (!res.writableEnded) res.end();
    } else {
      json(res, 200, {
        id,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: text || '',
              ...(reasoning ? { reasoning_content: reasoning } : {}),
              ...(hasTools ? { tool_calls: result.toolCalls } : {}),
            },
            finish_reason: hasTools ? 'tool_calls' : 'stop',
          },
        ],
        usage,
      });
    }
  } catch (e) {
    log('completion error:', e.message);
    if (streaming) {
      safeWrite(res, sseChunk(id, model, { content: '[pibop bridge error] ' + e.message }, 'error'));
      safeWrite(res, 'data: [DONE]\n\n');
      if (!res.writableEnded) res.end();
    } else {
      json(res, 500, { error: { message: e.message, type: 'server_error' } });
    }
  }
}

const server = http.createServer((req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS_HEADERS);
    res.end();
    return;
  }
  const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
  if (url.pathname === '/health') {
    return json(res, 200, {
      ok: true,
      name: 'PiBop',
      version: VERSION,
      acpExe: ACP_EXE,
      acpRunning: Boolean(acp),
      activeSessions: sessions.size,
      modelAuth: MODEL_AUTH_ENABLED,
      keySource: resolveMistralKey().source,
      models: modelCatalog.models.map((m) => m.id),
      defaultModel: modelCatalog.defaultModel,
      catalogSource: modelCatalog.source,
    });
  }
  // Credentials UI + API (own bearer token; never exposes the Mistral key).
  if (url.pathname === '/admin' || url.pathname.startsWith('/admin/')) {
    void handleAdmin(req, res, url, {
      onKeyChanged: () => restartAcp('api key changed'),
      acpRunning: () => Boolean(acp),
      modelAuth: MODEL_AUTH_ENABLED,
    }).then((handled) => {
      if (!handled) json(res, 404, { error: { message: 'not found: ' + url.pathname } });
    });
    return;
  }
  if (MODEL_AUTH_ENABLED && !bearerMatches(req.headers.authorization, resolveClientToken().token)) {
    res.writeHead(401, {
      ...CORS_HEADERS,
      'content-type': 'application/json; charset=utf-8',
      'www-authenticate': 'Bearer realm="pibop-model"',
    });
    res.end(JSON.stringify({ error: { message: 'client token required', type: 'authentication_error' } }));
    return;
  }
  if (url.pathname === '/v1/models' || url.pathname === '/models') {
    void getModelCatalog().then((catalog) => json(res, 200, {
      object: 'list',
      data: catalog.models.map((m) => ({
        id: m.id,
        object: 'model',
        created: 0,
        owned_by: 'mistral-vibe-acp',
        name: m.name,
      })),
    })).catch((error) => json(res, 500, {
      error: { message: error.message, type: 'catalog_error' },
    }));
    return;
  }
  if ((url.pathname === '/v1/chat/completions' || url.pathname === '/chat/completions') && req.method === 'POST') {
    return void handleChat(req, res);
  }
  json(res, 404, { error: { message: 'not found: ' + url.pathname } });
});

server.listen(PORT, HOST, () => {
  writePidFile(process.env.PIBOP_PID_FILE, { host: HOST, port: PORT });
  const key = resolveMistralKey();
  log(
    `listening on http://${HOST}:${PORT}/v1 (acp=${ACP_EXE}) | key=${key.source}` +
      ` | model auth=${MODEL_AUTH_ENABLED ? 'bearer (clientToken in ' + secretsFile() + ')' : 'off'}` +
      ` | admin UI at http://${HOST}:${PORT}/admin (adminToken in ${secretsFile()})`,
  );
});

function shutdown() {
  clearPidFile(process.env.PIBOP_PID_FILE);
  try {
    acp?.kill();
  } catch {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
