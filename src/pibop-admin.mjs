// HTTP admin interface for PiBop credentials.
// Lets you paste the Mistral API key (and read/rotate the LAN tokens) from a browser
// or curl instead of hardcoding secrets in docker-compose / the image.
//
//   GET    /admin                    HTML form (no secrets in the page)
//   GET    /admin/api/status         auth: admin token  -> key state + client token
//   POST   /admin/api/key            auth: admin token  -> {"api_key":"..."}
//   DELETE /admin/api/key            auth: admin token  -> remove stored key
//   POST   /admin/api/client-token/rotate  auth: admin token

import {
  bearerMatches,
  clearMistralKey,
  maskSecret,
  resolveAdminToken,
  resolveClientToken,
  resolveMistralKey,
  rotateClientToken,
  secretsFile,
  setMistralKey,
} from './pibop-secrets.mjs';

const MAX_BODY_BYTES = 64 * 1024;

const ADMIN_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>PiBop · credentials</title>
<style>
  :root { color-scheme: dark; }
  body { font: 15px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
         background:#0b0e14; color:#d7dce5; margin:0; padding:32px 16px; }
  main { max-width: 720px; margin: 0 auto; }
  h1 { font-size: 18px; letter-spacing: .14em; text-transform: uppercase; color:#f2c14e; margin:0 0 4px; }
  p.sub { color:#7d8798; margin:0 0 24px; }
  section { border:1px solid #1e2430; border-radius:8px; padding:16px; margin:0 0 16px; background:#11151d; }
  label { display:block; font-size:12px; text-transform:uppercase; letter-spacing:.08em; color:#7d8798; margin-bottom:6px; }
  input, button { font: inherit; }
  input[type=password], input[type=text] { width:100%; box-sizing:border-box; padding:8px 10px; border-radius:6px;
         border:1px solid #2a3242; background:#0b0e14; color:#d7dce5; }
  .row { display:flex; gap:8px; flex-wrap:wrap; margin-top:10px; }
  button { padding:8px 14px; border-radius:6px; border:1px solid #2a3242; background:#1a2130; color:#d7dce5; cursor:pointer; }
  button.primary { background:#f2c14e; border-color:#f2c14e; color:#0b0e14; font-weight:700; }
  button.danger { border-color:#5a2530; color:#ff8b9a; }
  button:hover { filter: brightness(1.1); }
  code, .val { word-break: break-all; color:#9ad1ff; }
  .kv { display:grid; grid-template-columns: 150px 1fr; gap:6px 12px; margin-top:12px; }
  .kv div:first-child { color:#7d8798; }
  #msg { min-height:20px; margin-top:8px; color:#8bd450; }
  #msg.err { color:#ff8b9a; }
</style>
</head>
<body>
<main>
  <h1>PiBop · credentials</h1>
  <p class="sub">Mistral API key lives in the PiBop secrets file, never in compose or the image.</p>

  <section>
    <label for="admin">Admin token</label>
    <input id="admin" type="password" autocomplete="off" placeholder="PIBOP_ADMIN_TOKEN or adminToken from secrets.json">
    <div class="row">
      <button id="load" class="primary" type="button">Load status</button>
      <button id="forget" type="button">Forget token</button>
    </div>
    <div id="msg"></div>
  </section>

  <section>
    <label for="apikey">Mistral API key</label>
    <input id="apikey" type="password" autocomplete="off" placeholder="mstrl_...">
    <div class="row">
      <button id="save" class="primary" type="button">Save key</button>
      <button id="remove" class="danger" type="button">Remove key</button>
    </div>
  </section>

  <section>
    <label>Status</label>
    <div class="kv" id="status"></div>
  </section>
</main>
<script>
const $ = (id) => document.getElementById(id);
const msg = (text, err) => { $('msg').textContent = text || ''; $('msg').className = err ? 'err' : ''; };
const token = () => $('admin').value.trim();
$('admin').value = localStorage.getItem('pibopAdminToken') || '';

async function api(path, options = {}) {
  const t = token();
  if (t) localStorage.setItem('pibopAdminToken', t);
  const res = await fetch(path, {
    ...options,
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + t, ...(options.headers || {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body?.error?.message || ('HTTP ' + res.status));
  return body;
}

function render(s) {
  const rows = [
    ['key source', s.keySource],
    ['key', s.keyMask || '(not set)'],
    ['model auth', s.modelAuth ? 'enabled' : 'disabled'],
    ['client token', s.clientToken || '(env override)'],
    ['client token src', s.clientTokenSource],
    ['admin token src', s.adminTokenSource],
    ['secrets file', s.secretsFile],
    ['vibe-acp', s.acpRunning ? 'running' : 'idle'],
  ];
  $('status').innerHTML = rows
    .map(([k, v]) => '<div>' + k + '</div><div class="val">' + String(v ?? '') + '</div>')
    .join('');
}

async function reload() {
  try {
    render(await api('/admin/api/status'));
    msg('Status loaded.');
  } catch (e) { msg(e.message, true); }
}

$('load').onclick = reload;
$('forget').onclick = () => { localStorage.removeItem('pibopAdminToken'); $('admin').value = ''; msg('Token forgotten.'); };
$('save').onclick = async () => {
  const api_key = $('apikey').value.trim();
  if (!api_key) return msg('Paste the key first.', true);
  try {
    const s = await api('/admin/api/key', { method: 'POST', body: JSON.stringify({ api_key }) });
    $('apikey').value = '';
    render(s);
    msg('Key saved. Vibe restarts on the next request.');
  } catch (e) { msg(e.message, true); }
};
$('remove').onclick = async () => {
  try { render(await api('/admin/api/key', { method: 'DELETE' })); msg('Key removed.'); } catch (e) { msg(e.message, true); }
};
if (localStorage.getItem('pibopAdminToken')) reload();
</script>
</body>
</html>`;

function json(res, status, obj, extraHeaders = {}) {
  if (res.writableEnded) return;
  const payload = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

async function readJson(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      const err = new Error('request body too large');
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw.startsWith('{')) return {};
  try {
    return JSON.parse(raw);
  } catch {
    const err = new Error('invalid JSON');
    err.status = 400;
    throw err;
  }
}

function validateKey(value) {
  const key = typeof value === 'string' ? value.trim() : '';
  if (!key) throw Object.assign(new Error('api_key is required'), { status: 400 });
  if (key.length < 8 || key.length > 512) throw Object.assign(new Error('api_key length looks wrong'), { status: 400 });
  if (/[\s\u0000-\u001f\u007f]/.test(key)) throw Object.assign(new Error('api_key contains whitespace/control chars'), { status: 400 });
  return key;
}

export function credentialsStatus({ acpRunning, modelAuth, adminToken, clientToken }) {
  const key = resolveMistralKey();
  return {
    ok: true,
    keySource: key.source,
    keyMask: maskSecret(key.key),
    modelAuth,
    clientToken: clientToken.source === 'env' ? '' : clientToken.token,
    clientTokenSource: clientToken.source,
    adminTokenSource: adminToken.source,
    secretsFile: secretsFile(),
    acpRunning: Boolean(acpRunning),
  };
}

// Returns true when the request was an /admin route and has been answered.
export async function handleAdmin(req, res, url, ctx = {}) {
  const { onKeyChanged = () => {}, acpRunning = () => false, modelAuth = false } = ctx;
  const pathname = url.pathname;

  if (pathname === '/admin' || pathname === '/admin/') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      json(res, 405, { error: 'method not allowed' });
      return true;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(req.method === 'HEAD' ? undefined : ADMIN_HTML);
    return true;
  }
  if (!pathname.startsWith('/admin/api/')) return false;

  const adminToken = resolveAdminToken();
  if (!bearerMatches(req.headers.authorization, adminToken.token)) {
    json(res, 401, { error: { message: 'admin token required' } }, { 'www-authenticate': 'Bearer realm="pibop-admin"' });
    return true;
  }

  const clientToken = resolveClientToken();
  const status = () => credentialsStatus({ acpRunning: acpRunning(), modelAuth, adminToken, clientToken: resolveClientToken() });

  try {
    if (pathname === '/admin/api/status' && req.method === 'GET') {
      json(res, 200, status());
      return true;
    }
    if (pathname === '/admin/api/key' && req.method === 'POST') {
      const body = await readJson(req);
      const key = validateKey(body.api_key ?? body.mistral_api_key ?? body.key);
      setMistralKey(key);
      onKeyChanged();
      json(res, 200, status());
      return true;
    }
    if (pathname === '/admin/api/key' && req.method === 'DELETE') {
      clearMistralKey();
      onKeyChanged();
      json(res, 200, status());
      return true;
    }
    if (pathname === '/admin/api/client-token/rotate' && req.method === 'POST') {
      rotateClientToken();
      json(res, 200, status());
      return true;
    }
    json(res, 404, { error: { message: 'not found: ' + pathname } });
  } catch (err) {
    json(res, err.status || 500, { error: { message: err.message } });
  }
  return true;
}
