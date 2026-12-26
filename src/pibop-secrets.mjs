// Secrets store for PiBop: Mistral API key + LAN tokens.
// Kept in ~/.vibe/pibop/secrets.json (mode 0600). In the Docker/Unraid deployment
// /root/.vibe is the persisted appdata volume, so secrets survive recreates and
// never have to live in docker-compose.yml, the Unraid template or the image.
// Zero external dependencies — Node.js built-ins only.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function secretsFile(env = process.env) {
  if (env.PIBOP_SECRETS_FILE && env.PIBOP_SECRETS_FILE.trim()) {
    return path.resolve(env.PIBOP_SECRETS_FILE.trim());
  }
  const dir = env.PIBOP_SECRETS_DIR && env.PIBOP_SECRETS_DIR.trim()
    ? path.resolve(env.PIBOP_SECRETS_DIR.trim())
    : path.join(os.homedir(), '.vibe', 'pibop');
  return path.join(dir, 'secrets.json');
}

export function readSecrets(env = process.env) {
  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(secretsFile(env), 'utf8'));
  } catch {
    raw = null;
  }
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    version: 1,
    mistralApiKey: typeof obj.mistralApiKey === 'string' ? obj.mistralApiKey : '',
    adminToken: typeof obj.adminToken === 'string' ? obj.adminToken : '',
    clientToken: typeof obj.clientToken === 'string' ? obj.clientToken : '',
  };
}

export function writeSecrets(patch, env = process.env) {
  const file = secretsFile(env);
  const next = { ...readSecrets(env), ...patch, version: 1, updatedAt: new Date().toISOString() };
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Best effort on filesystems without POSIX modes.
  }
  return next;
}

// Cheap change detector: bridges respawn vibe-acp when the store is touched.
export function secretsRevision(env = process.env) {
  try {
    const st = fs.statSync(secretsFile(env));
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return 'none';
  }
}

function randomToken() {
  return crypto.randomBytes(24).toString('base64url');
}

export function resolveAdminToken(env = process.env) {
  if (env.PIBOP_ADMIN_TOKEN && env.PIBOP_ADMIN_TOKEN.trim()) {
    return { token: env.PIBOP_ADMIN_TOKEN.trim(), source: 'env' };
  }
  const cur = readSecrets(env);
  if (cur.adminToken) return { token: cur.adminToken, source: 'file' };
  const token = randomToken();
  writeSecrets({ adminToken: token }, env);
  return { token, source: 'generated' };
}

export function resolveClientToken(env = process.env, { create = true } = {}) {
  if (env.PIBOP_MODEL_TOKEN && env.PIBOP_MODEL_TOKEN.trim()) {
    return { token: env.PIBOP_MODEL_TOKEN.trim(), source: 'env' };
  }
  const cur = readSecrets(env);
  if (cur.clientToken) return { token: cur.clientToken, source: 'file' };
  if (!create) return { token: '', source: 'none' };
  const token = randomToken();
  writeSecrets({ clientToken: token }, env);
  return { token, source: 'generated' };
}

export function rotateClientToken(env = process.env) {
  const token = randomToken();
  writeSecrets({ clientToken: token }, env);
  return token;
}

export function resolveMistralKey(env = process.env) {
  if (env.MISTRAL_API_KEY && env.MISTRAL_API_KEY.trim()) {
    return { key: env.MISTRAL_API_KEY.trim(), source: 'env' };
  }
  const cur = readSecrets(env);
  if (cur.mistralApiKey && cur.mistralApiKey.trim()) {
    return { key: cur.mistralApiKey.trim(), source: 'file' };
  }
  return { key: '', source: 'none' };
}

export function setMistralKey(key, env = process.env) {
  writeSecrets({ mistralApiKey: key }, env);
}

export function clearMistralKey(env = process.env) {
  writeSecrets({ mistralApiKey: '' }, env);
}

export function maskSecret(value) {
  const s = String(value || '');
  if (!s) return '';
  if (s.length <= 8) return '••••';
  return `${s.slice(0, 4)}…${s.slice(-4)} (${s.length} chars)`;
}

// Constant-time bearer check.
export function bearerMatches(header, expected) {
  if (!expected) return false;
  const m = /^Bearer\s+(.+)$/i.exec(String(header || '').trim());
  if (!m) return false;
  const a = Buffer.from(m[1]);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}
