// Cross-platform PiBop installer, uninstaller, service manager, and doctor for `pi`.
// Supports Windows, macOS, and Linux with zero external npm dependencies.

import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_HOST,
  DEFAULT_MODEL,
  DEFAULT_PORT,
  VERSION,
  buildEnabledModels,
  catalogModelId,
  buildMcpServerEntry,
  buildModelProviderEntry,
  defaultUsageLog,
  resolveAcpExe,
  resolvePiAgentDir,
} from './pibop-shared.mjs';
import { resolveClientToken } from './pibop-secrets.mjs';
import { loadModelCatalog } from './pibop-catalog.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const REPO_ROOT = path.resolve(__dirname, '..');

// ---------------------------------------------------------------- JSON helpers

function timestampTag() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-` +
    `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
  );
}

function readJsonOrDefault(filePath, fallback) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { data: parsed, existed: true, raw };
    }
    throw new Error(`Expected JSON object in ${filePath}`);
  } catch (err) {
    if (err.code === 'ENOENT') {
      return { data: structuredClone(fallback), existed: false, raw: null };
    }
    throw new Error(`Cannot parse ${filePath}: ${err.message}`);
  }
}

function writeJsonWithBackup(filePath, obj, { backup = true } = {}) {
  const nextRaw = JSON.stringify(obj, null, 2) + '\n';
  let prevRaw = null;
  let prevMode = null;
  try {
    prevRaw = fs.readFileSync(filePath, 'utf8');
    prevMode = fs.statSync(filePath).mode & 0o777;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  if (prevRaw === nextRaw) {
    return { changed: false, backupPath: null };
  }

  // These files carry keys (the bridge's client token, other providers' apiKeys, MCP env
  // blocks), so a backup is owner-only and a new file starts out that way; a rewritten file
  // keeps the mode it had.
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  let backupPath = null;
  if (backup && prevRaw !== null) {
    backupPath = `${filePath}.bak.${timestampTag()}-pibop`;
    fs.writeFileSync(backupPath, prevRaw, { encoding: 'utf8', mode: 0o600 });
  }

  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, nextRaw, { encoding: 'utf8', mode: prevMode ?? 0o600 });
  fs.renameSync(tmp, filePath);
  return { changed: true, backupPath };
}

function normalizePathForCompare(p) {
  const resolved = path.resolve(String(p || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isRememberModelPath(entry) {
  if (typeof entry !== 'string') return false;
  const base = path.basename(entry.replace(/\\/g, '/')).toLowerCase();
  return base === 'remember-model.ts' || base === 'remember-model.js';
}

// ---------------------------------------------------------------- health / PID

export function pidFilePath(piAgentDir) {
  return path.join(piAgentDir, 'pibop.pid');
}

export function logFilePath(piAgentDir) {
  return path.join(piAgentDir, 'pibop-server.log');
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

export function readPidFile(piAgentDir) {
  try {
    const raw = fs.readFileSync(pidFilePath(piAgentDir), 'utf8').trim();
    const parsed = JSON.parse(raw);
    if (parsed && Number.isInteger(parsed.pid)) return parsed;
  } catch {
    // Also tolerate plain integer PID files.
    try {
      const pid = Number.parseInt(fs.readFileSync(pidFilePath(piAgentDir), 'utf8').trim(), 10);
      if (Number.isInteger(pid) && pid > 0) return { pid, host: DEFAULT_HOST, port: DEFAULT_PORT };
    } catch {}
  }
  return null;
}

export function checkHealth({ host = DEFAULT_HOST, port = DEFAULT_PORT, timeoutMs = 1500 } = {}) {
  return new Promise((resolve) => {
    const req = http.get({ host, port, path: '/health', timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          resolve({ ok: res.statusCode === 200 && Boolean(data.ok), status: res.statusCode, data });
        } catch {
          resolve({ ok: false, status: res.statusCode, data: null });
        }
      });
    });
    req.on('error', () => resolve({ ok: false, status: 0, data: null }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, status: 0, data: null });
    });
  });
}

// `GET url`: { status, body }, with status 0 when nothing answered.
function httpGet({ url, headers = {}, timeoutMs = 1500 }) {
  return new Promise((resolve) => {
    let target;
    try {
      target = new URL(url);
    } catch {
      return resolve({ status: 0, body: null });
    }
    const client = target.protocol === 'https:' ? https : http;
    const req = client.get(
      {
        host: target.hostname,
        port: Number(target.port || (target.protocol === 'https:' ? 443 : 80)),
        path: `${target.pathname}${target.search}`,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', () => resolve({ status: 0, body: null }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ status: 0, body: null });
    });
  });
}

async function waitForHealth({ host, port, timeoutMs = 5000 }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await checkHealth({ host, port, timeoutMs: 800 });
    if (res.ok) return res;
    await new Promise((r) => setTimeout(r, 200));
  }
  return { ok: false, status: 0, data: null };
}

// ---------------------------------------------------------------- OS autostart

function windowsStartupVbsPath() {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'PiBop Model Server.vbs');
}

function macLaunchAgentPath() {
  return path.join(os.homedir(), 'Library', 'LaunchAgents', 'dev.pibop.model-server.plist');
}

function linuxSystemdUnitPath() {
  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(configHome, 'systemd', 'user', 'pibop.service');
}

function xmlEscape(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Launcher texts, kept pure so their content can be checked on any platform. Each one
// passes PIBOP_PID_FILE: the bridge then records itself, and `pibop stop` finds it.

export function windowsStartupVbs({ nodePath, bridgePath, vibeAcpPath, host, port, cwd, usageLog, pidFile }) {
  const esc = (s) => String(s).replace(/"/g, '""');
  return [
    "' Auto-generated by PiBop installer — launches the local PiBop model bridge hidden on login.",
    'Set sh = CreateObject("WScript.Shell")',
    'Set env = sh.Environment("Process")',
    `env("VIBE_ACP_EXE") = "${esc(vibeAcpPath)}"`,
    `env("VIBE_BRIDGE_CWD") = "${esc(cwd)}"`,
    `env("VIBE_BRIDGE_USAGE_LOG") = "${esc(usageLog)}"`,
    `env("VIBE_MODEL_HOST") = "${esc(host)}"`,
    `env("VIBE_MODEL_PORT") = "${esc(String(port))}"`,
    `env("PIBOP_PID_FILE") = "${esc(pidFile)}"`,
    `sh.Run """${esc(nodePath)}"" ""${esc(bridgePath)}""", 0, False`,
    '',
  ].join('\r\n');
}

export function macLaunchAgentPlist({
  nodePath,
  bridgePath,
  vibeAcpPath,
  host,
  port,
  cwd,
  usageLog,
  pidFile,
  logFile,
}) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>dev.pibop.model-server</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(nodePath)}</string>
    <string>${xmlEscape(bridgePath)}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>VIBE_ACP_EXE</key>
    <string>${xmlEscape(vibeAcpPath)}</string>
    <key>VIBE_BRIDGE_CWD</key>
    <string>${xmlEscape(cwd)}</string>
    <key>VIBE_BRIDGE_USAGE_LOG</key>
    <string>${xmlEscape(usageLog)}</string>
    <key>VIBE_MODEL_HOST</key>
    <string>${xmlEscape(host)}</string>
    <key>VIBE_MODEL_PORT</key>
    <string>${xmlEscape(String(port))}</string>
    <key>PIBOP_PID_FILE</key>
    <string>${xmlEscape(pidFile)}</string>
  </dict>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(cwd)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xmlEscape(logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(logFile)}</string>
</dict>
</plist>
`;
}

export function linuxSystemdUnit({ nodePath, bridgePath, vibeAcpPath, host, port, cwd, usageLog, pidFile }) {
  const quote = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  return `[Unit]
Description=PiBop Local OpenAI-Compatible Bridge for Mistral Vibe
After=network.target

[Service]
Type=simple
ExecStart=${quote(nodePath)} ${quote(bridgePath)}
WorkingDirectory=${cwd}
Environment=VIBE_ACP_EXE=${quote(vibeAcpPath)}
Environment=VIBE_BRIDGE_CWD=${quote(cwd)}
Environment=VIBE_BRIDGE_USAGE_LOG=${quote(usageLog)}
Environment=VIBE_MODEL_HOST=${quote(host)}
Environment=VIBE_MODEL_PORT=${quote(String(port))}
Environment=PIBOP_PID_FILE=${quote(pidFile)}
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
`;
}

export function installAutostartService({
  repoRoot = REPO_ROOT,
  nodePath = process.execPath,
  vibeAcpPath = resolveAcpExe(),
  host = DEFAULT_HOST,
  port = DEFAULT_PORT,
  cwd = os.homedir(),
  usageLog = defaultUsageLog(),
  piAgentDir = resolvePiAgentDir(),
} = {}) {
  const bridgePath = path.join(repoRoot, 'src', 'pibop-openai-bridge.mjs');
  const serverLog = logFilePath(piAgentDir);
  const launch = {
    nodePath,
    bridgePath,
    vibeAcpPath,
    host,
    port,
    cwd,
    usageLog,
    pidFile: pidFilePath(piAgentDir),
    logFile: serverLog,
  };

  if (process.platform === 'win32') {
    const vbsPath = windowsStartupVbsPath();
    fs.mkdirSync(path.dirname(vbsPath), { recursive: true });
    fs.writeFileSync(vbsPath, windowsStartupVbs(launch), 'utf8');
    return { installed: true, kind: 'windows-startup', path: vbsPath, active: false };
  }

  if (process.platform === 'darwin') {
    const plistPath = macLaunchAgentPath();
    fs.mkdirSync(path.dirname(plistPath), { recursive: true });
    fs.mkdirSync(piAgentDir, { recursive: true });
    fs.writeFileSync(plistPath, macLaunchAgentPlist(launch), 'utf8');
    const uid = typeof process.getuid === 'function' ? process.getuid() : '';
    spawnSync('launchctl', ['bootout', `gui/${uid}`, plistPath], { stdio: 'ignore' });
    const loaded = spawnSync('launchctl', ['bootstrap', `gui/${uid}`, plistPath], { stdio: 'ignore' });
    return { installed: true, kind: 'launchd', path: plistPath, active: loaded.status === 0 };
  }

  // Linux / POSIX (systemd user unit if available)
  const unitPath = linuxSystemdUnitPath();
  fs.mkdirSync(path.dirname(unitPath), { recursive: true });
  fs.writeFileSync(unitPath, linuxSystemdUnit(launch), 'utf8');
  let active = false;
  const reload = spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' });
  if (reload.status === 0) {
    const enabled = spawnSync('systemctl', ['--user', 'enable', '--now', 'pibop.service'], { stdio: 'ignore' });
    active = enabled.status === 0;
  }
  return { installed: true, kind: 'systemd-user', path: unitPath, active };
}

export function uninstallAutostartService() {
  if (process.platform === 'win32') {
    const vbsPath = windowsStartupVbsPath();
    if (fs.existsSync(vbsPath)) {
      fs.unlinkSync(vbsPath);
      return { removed: true, kind: 'windows-startup', path: vbsPath };
    }
    return { removed: false, kind: 'windows-startup', path: vbsPath };
  }

  if (process.platform === 'darwin') {
    const plistPath = macLaunchAgentPath();
    const uid = typeof process.getuid === 'function' ? process.getuid() : '';
    spawnSync('launchctl', ['bootout', `gui/${uid}`, plistPath], { stdio: 'ignore' });
    if (fs.existsSync(plistPath)) {
      fs.unlinkSync(plistPath);
      return { removed: true, kind: 'launchd', path: plistPath };
    }
    return { removed: false, kind: 'launchd', path: plistPath };
  }

  const unitPath = linuxSystemdUnitPath();
  spawnSync('systemctl', ['--user', 'disable', '--now', 'pibop.service'], { stdio: 'ignore' });
  if (fs.existsSync(unitPath)) {
    fs.unlinkSync(unitPath);
    spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' });
    return { removed: true, kind: 'systemd-user', path: unitPath };
  }
  return { removed: false, kind: 'systemd-user', path: unitPath };
}

// ---------------------------------------------------------------- process control

export async function startServer({
  repoRoot = REPO_ROOT,
  piAgentDir = resolvePiAgentDir(),
  nodePath = process.execPath,
  vibeAcpPath = resolveAcpExe(),
  host = DEFAULT_HOST,
  port = DEFAULT_PORT,
  cwd = os.homedir(),
  usageLog = defaultUsageLog(),
} = {}) {
  const existingHealth = await checkHealth({ host, port, timeoutMs: 800 });
  if (existingHealth.ok) {
    return { started: false, alreadyRunning: true, health: existingHealth };
  }

  fs.mkdirSync(piAgentDir, { recursive: true });
  const bridgePath = path.join(repoRoot, 'src', 'pibop-openai-bridge.mjs');
  const logPath = logFilePath(piAgentDir);
  const pidFile = pidFilePath(piAgentDir);
  const logFd = fs.openSync(logPath, 'a');

  const child = spawn(nodePath, [bridgePath], {
    cwd,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', logFd, logFd],
    env: {
      ...process.env,
      VIBE_ACP_EXE: vibeAcpPath,
      VIBE_BRIDGE_CWD: cwd,
      VIBE_BRIDGE_USAGE_LOG: usageLog,
      VIBE_MODEL_HOST: host,
      VIBE_MODEL_PORT: String(port),
      PIBOP_PID_FILE: pidFile,
    },
  });
  child.unref();
  fs.closeSync(logFd);

  fs.writeFileSync(
    pidFile,
    JSON.stringify({ pid: child.pid, host, port, startedAt: new Date().toISOString() }, null, 2) + '\n',
    'utf8',
  );

  const health = await waitForHealth({ host, port, timeoutMs: 5000 });
  return { started: true, alreadyRunning: false, pid: child.pid, logPath, health };
}

// A service manager may run its own copy of the bridge (launchd's KeepAlive even relaunches
// a killed one), so it is stopped there before the process the pid file points at.
function stopManagedService() {
  try {
    if (process.platform === 'darwin') {
      const plistPath = macLaunchAgentPath();
      if (fs.existsSync(plistPath)) {
        const uid = typeof process.getuid === 'function' ? process.getuid() : '';
        spawnSync('launchctl', ['bootout', `gui/${uid}`, plistPath], { stdio: 'ignore' });
      }
    } else if (process.platform !== 'win32' && fs.existsSync(linuxSystemdUnitPath())) {
      spawnSync('systemctl', ['--user', 'stop', 'pibop.service'], { stdio: 'ignore' });
    }
  } catch {
    // Nothing installed, or no service manager on this machine.
  }
}

export async function stopServer({ piAgentDir = resolvePiAgentDir() } = {}) {
  stopManagedService();
  const info = readPidFile(piAgentDir);
  let stopped = false;

  if (info && isProcessAlive(info.pid)) {
    try {
      process.kill(info.pid, 'SIGTERM');
      stopped = true;
    } catch {}
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline && isProcessAlive(info.pid)) {
      await new Promise((r) => setTimeout(r, 100));
    }
    if (isProcessAlive(info.pid)) {
      try {
        process.kill(info.pid, 'SIGKILL');
      } catch {}
    }
  }

  try {
    fs.unlinkSync(pidFilePath(piAgentDir));
  } catch {}

  return { stopped, pid: info?.pid ?? null };
}

export async function serverStatus({
  piAgentDir = resolvePiAgentDir(),
  host = DEFAULT_HOST,
  port = DEFAULT_PORT,
} = {}) {
  const pidInfo = readPidFile(piAgentDir);
  const targetHost = pidInfo?.host || host;
  const targetPort = pidInfo?.port || port;
  const health = await checkHealth({ host: targetHost, port: targetPort, timeoutMs: 1200 });
  const pidAlive = pidInfo ? isProcessAlive(pidInfo.pid) : false;
  return {
    running: health.ok,
    host: targetHost,
    port: targetPort,
    pid: pidAlive ? pidInfo.pid : null,
    health: health.data,
    logPath: logFilePath(piAgentDir),
  };
}

// ---------------------------------------------------------------- install / uninstall

export async function installPiBop(opts = {}) {
  const repoRoot = path.resolve(opts.repoRoot || REPO_ROOT);
  const piAgentDir = path.resolve(opts.piAgentDir || resolvePiAgentDir());
  const nodePath = opts.nodePath || process.execPath;
  const vibeAcpPath = opts.vibeAcpPath || resolveAcpExe();
  const host = opts.host || DEFAULT_HOST;
  const port = Number(opts.port || DEFAULT_PORT);
  const cwd = opts.cwd || os.homedir();
  const usageLog = opts.usageLog || defaultUsageLog();
  const setDefault = Boolean(opts.setDefault);
  const installService = opts.installService !== false;
  const autoStart = opts.startServer !== false;
  const catalog = await loadModelCatalog({ acpExe: vibeAcpPath, cwd });
  const models = catalog.models;
  const defaultModel = catalog.defaultModel || DEFAULT_MODEL;

  const mcpBridgePath = path.join(repoRoot, 'src', 'pibop-mcp-bridge.mjs');
  const extensionPath = path.join(repoRoot, 'src', 'remember-model.ts');

  fs.mkdirSync(piAgentDir, { recursive: true });

  // 1. ~/.pi/agent/mcp.json
  const mcpPath = path.join(piAgentDir, 'mcp.json');
  const mcpState = readJsonOrDefault(mcpPath, {
    $schema: 'https://pi.dev/schemas/settings.schema.json',
    mcpServers: {},
  });
  if (!mcpState.data.mcpServers || typeof mcpState.data.mcpServers !== 'object') {
    mcpState.data.mcpServers = {};
  }
  mcpState.data.mcpServers.pibop = buildMcpServerEntry({
    nodePath,
    mcpBridgePath,
    vibeAcpPath,
    cwd,
    usageLog,
  });
  const mcpWrite = writeJsonWithBackup(mcpPath, mcpState.data);

  // 2. ~/.pi/agent/models.json
  // pi sends this key on every vibe/* turn, and the bridge only accepts its client token.
  const modelsPath = path.join(piAgentDir, 'models.json');
  const modelsState = readJsonOrDefault(modelsPath, { providers: {} });
  if (!modelsState.data.providers || typeof modelsState.data.providers !== 'object') {
    modelsState.data.providers = {};
  }
  modelsState.data.providers.vibe = buildModelProviderEntry({ host, port, apiKey: resolveClientToken().token, models });
  const modelsWrite = writeJsonWithBackup(modelsPath, modelsState.data);

  // 3. ~/.pi/agent/settings.json
  const settingsPath = path.join(piAgentDir, 'settings.json');
  const settingsState = readJsonOrDefault(settingsPath, {});
  const settings = settingsState.data;

  const existingExts = Array.isArray(settings.extensions) ? settings.extensions : [];
  const filteredExts = existingExts.filter((e) => !isRememberModelPath(e));
  filteredExts.push(extensionPath);
  settings.extensions = filteredExts;

  const modelIds = buildEnabledModels(models);
  const existingModels = Array.isArray(settings.enabledModels) ? settings.enabledModels : [];
  // A successful ACP discovery is authoritative for PiBop's own provider, so every vibe/*
  // entry is rewritten. With the offline fallback, only vibe/* models that left the static
  // catalog are pruned (they would fail to load in pi).
  const mergedModels =
    catalog.source === 'acp'
      ? existingModels.filter((m) => typeof m !== 'string' || !m.startsWith('vibe/'))
      : existingModels.filter(
          (m) => typeof m !== 'string' || !m.startsWith('vibe/') || modelIds.includes(m),
        );
  for (const modelId of modelIds) {
    if (!mergedModels.includes(modelId)) mergedModels.push(modelId);
  }
  settings.enabledModels = mergedModels;

  // Only a default pi could not load is replaced. One naming a model the catalog runs — by
  // its id, a Vibe id, or an alias (mistral-5) — becomes that model's id, so the choice
  // survives; anything else falls back to the catalog's default.
  const discoveredIds = models.map((m) => m.id);
  const vibeDefaultId =
    settings.defaultProvider === 'vibe'
      ? discoveredIds.includes(settings.defaultModel)
        ? settings.defaultModel
        : catalogModelId(settings.defaultModel)
      : null;
  const staleDefault = settings.defaultProvider === 'vibe' && !vibeDefaultId;
  if (setDefault || staleDefault || (!settings.defaultProvider && !settings.defaultModel)) {
    settings.defaultProvider = 'vibe';
    settings.defaultModel = defaultModel;
  } else if (vibeDefaultId) {
    settings.defaultModel = vibeDefaultId;
  }
  const settingsWrite = writeJsonWithBackup(settingsPath, settings);

  // 4. Autostart service (optional)
  let service = { installed: false, kind: 'none', path: null, active: false };
  if (installService) {
    try {
      service = installAutostartService({
        repoRoot,
        nodePath,
        vibeAcpPath,
        host,
        port,
        cwd,
        usageLog,
        piAgentDir,
      });
    } catch (err) {
      service = { installed: false, kind: 'error', error: err.message };
    }
  }

  // 5. Start local model bridge (optional)
  let server = { started: false, alreadyRunning: false, health: { ok: false } };
  if (autoStart) {
    // If systemd/launchd already activated it, wait briefly before spawning detached.
    if (service.active) {
      const health = await waitForHealth({ host, port, timeoutMs: 3000 });
      if (health.ok) {
        server = { started: true, alreadyRunning: false, managedByService: true, health };
      } else {
        server = await startServer({ repoRoot, piAgentDir, nodePath, vibeAcpPath, host, port, cwd, usageLog });
      }
    } else {
      server = await startServer({ repoRoot, piAgentDir, nodePath, vibeAcpPath, host, port, cwd, usageLog });
    }
  }

  return {
    version: VERSION,
    repoRoot,
    piAgentDir,
    nodePath,
    vibeAcpPath,
    catalog: {
      source: catalog.source,
      defaultModel,
      count: models.length,
      error: catalog.error || null,
    },
    vibeAcpFound: fs.existsSync(vibeAcpPath),
    host,
    port,
    files: {
      mcp: { path: mcpPath, ...mcpWrite },
      models: { path: modelsPath, ...modelsWrite },
      settings: { path: settingsPath, ...settingsWrite },
    },
    service,
    server,
  };
}

export async function uninstallPiBop(opts = {}) {
  const piAgentDir = path.resolve(opts.piAgentDir || resolvePiAgentDir());
  const removeService = opts.removeService !== false;

  const stop = await stopServer({ piAgentDir });
  const service = removeService ? uninstallAutostartService() : { removed: false };

  const changes = {};

  // 1. mcp.json
  const mcpPath = path.join(piAgentDir, 'mcp.json');
  if (fs.existsSync(mcpPath)) {
    const mcpState = readJsonOrDefault(mcpPath, { mcpServers: {} });
    if (mcpState.data.mcpServers && 'pibop' in mcpState.data.mcpServers) {
      delete mcpState.data.mcpServers.pibop;
      changes.mcp = writeJsonWithBackup(mcpPath, mcpState.data);
    }
  }

  // 2. models.json
  const modelsPath = path.join(piAgentDir, 'models.json');
  if (fs.existsSync(modelsPath)) {
    const modelsState = readJsonOrDefault(modelsPath, { providers: {} });
    if (modelsState.data.providers && 'vibe' in modelsState.data.providers) {
      delete modelsState.data.providers.vibe;
      changes.models = writeJsonWithBackup(modelsPath, modelsState.data);
    }
  }

  // 3. settings.json
  const settingsPath = path.join(piAgentDir, 'settings.json');
  if (fs.existsSync(settingsPath)) {
    const settingsState = readJsonOrDefault(settingsPath, {});
    const s = settingsState.data;
    if (Array.isArray(s.extensions)) {
      s.extensions = s.extensions.filter((e) => !isRememberModelPath(e));
    }
    if (Array.isArray(s.enabledModels)) {
      s.enabledModels = s.enabledModels.filter((m) => typeof m !== 'string' || !m.startsWith('vibe/'));
    }
    if (s.defaultProvider === 'vibe') {
      delete s.defaultProvider;
      delete s.defaultModel;
    }
    changes.settings = writeJsonWithBackup(settingsPath, s);
  }

  return { piAgentDir, stop, service, changes };
}

export async function runDoctor(opts = {}) {
  const piAgentDir = path.resolve(opts.piAgentDir || resolvePiAgentDir());
  const host = opts.host || DEFAULT_HOST;
  const port = Number(opts.port || DEFAULT_PORT);
  const vibeAcpPath = opts.vibeAcpPath || resolveAcpExe();
  const nodeMajor = Number(process.versions.node.split('.')[0]);

  const checks = [];
  checks.push({
    name: 'Node.js runtime',
    ok: nodeMajor >= 18,
    detail: `v${process.versions.node} (${process.execPath})`,
    fix: nodeMajor < 18 ? 'Upgrade to Node.js 18 or newer.' : null,
  });

  const acpExists = fs.existsSync(vibeAcpPath);
  checks.push({
    name: 'Mistral Vibe ACP executable',
    ok: acpExists,
    detail: acpExists ? vibeAcpPath : `not found (tried ${vibeAcpPath})`,
    fix: acpExists ? null : 'Install Mistral Vibe (`vibe-acp`) or set VIBE_ACP_EXE=/path/to/vibe-acp.',
  });

  // Check mcp.json
  const mcpPath = path.join(piAgentDir, 'mcp.json');
  let mcpOk = false;
  let mcpDetail = `missing ${mcpPath}`;
  if (fs.existsSync(mcpPath)) {
    try {
      const d = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
      const entry = d?.mcpServers?.pibop;
      const script = entry?.args?.[0];
      mcpOk = Boolean(entry && entry.enabled !== false && script && fs.existsSync(script));
      mcpDetail = mcpOk ? `configured (${script})` : 'pibop entry missing or target file does not exist';
    } catch (e) {
      mcpDetail = `invalid JSON: ${e.message}`;
    }
  }
  checks.push({
    name: 'pi MCP server (mcp.json)',
    ok: mcpOk,
    detail: mcpDetail,
    fix: mcpOk ? null : 'Run `pibop install` to register mcpServers.pibop.',
  });

  // Check models.json
  const modelsPath = path.join(piAgentDir, 'models.json');
  let modelsOk = false;
  let modelsDetail = `missing ${modelsPath}`;
  let configuredUrl = `http://${host}:${port}/v1`;
  let vibeEntry = null;
  if (fs.existsSync(modelsPath)) {
    try {
      const d = JSON.parse(fs.readFileSync(modelsPath, 'utf8'));
      const entry = d?.providers?.vibe;
      vibeEntry = entry;
      modelsOk = Boolean(entry && entry.baseUrl && Array.isArray(entry.models) && entry.models.length > 0);
      if (entry?.baseUrl) configuredUrl = entry.baseUrl;
      modelsDetail = modelsOk ? `${entry.models.length} models -> ${entry.baseUrl}` : 'providers.vibe missing';
    } catch (e) {
      modelsDetail = `invalid JSON: ${e.message}`;
    }
  }
  checks.push({
    name: 'pi model provider (models.json)',
    ok: modelsOk,
    detail: modelsDetail,
    fix: modelsOk ? null : 'Run `pibop install` to register providers.vibe.',
  });

  // Check settings.json
  const settingsPath = path.join(piAgentDir, 'settings.json');
  let settingsOk = false;
  let settingsDetail = `missing ${settingsPath}`;
  if (fs.existsSync(settingsPath)) {
    try {
      const d = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      const ext = (d.extensions || []).find((e) => isRememberModelPath(e));
      settingsOk = Boolean(ext && fs.existsSync(ext));
      settingsDetail = settingsOk ? `remember-model enabled (${ext})` : 'remember-model extension not registered';
    } catch (e) {
      settingsDetail = `invalid JSON: ${e.message}`;
    }
  }
  checks.push({
    name: 'pi sticky-model extension (settings.json)',
    ok: settingsOk,
    detail: settingsDetail,
    fix: settingsOk ? null : 'Run `pibop install` to register remember-model.ts.',
  });

  // Check the bridge pi talks to: health and key are asked at the address in models.json,
  // whatever a local pid file may say.
  let healthUrl = `http://${host}:${port}/health`;
  try {
    healthUrl = `${new URL(configuredUrl).origin}/health`;
  } catch {}
  const healthRes = await httpGet({ url: healthUrl, timeoutMs: 1200 });
  let health = null;
  if (healthRes.status === 200) {
    try {
      health = JSON.parse(healthRes.body);
    } catch {}
  }
  const running = Boolean(health?.ok);
  checks.push({
    name: 'PiBop local model server',
    ok: running,
    detail: running ? `healthy at ${healthUrl} (v${health.version || '?'})` : `not responding at ${healthUrl}`,
    fix: running ? null : 'Run `pibop start` to launch the local model server.',
  });

  // The key pi sends must be the bridge's client token: anything else is a 401 on every
  // vibe/* turn. Asked of the bridge itself, so a rotated or remote token is caught too.
  const fixKey = `Run \`pibop install\` for a bridge on this machine, or put its client token in providers.vibe.apiKey (shown at ${configuredUrl.replace(/\/v1\/?$/, '')}/admin).`;
  let keyOk = true;
  let keyDetail = 'not checked (model server is down)';
  let keyFix = null;
  if (running) {
    if (health.modelAuth === false) {
      keyDetail = 'model endpoint accepts any key (auth off)';
    } else if (!vibeEntry || typeof vibeEntry.apiKey !== 'string' || !vibeEntry.apiKey) {
      keyOk = false;
      keyDetail = vibeEntry ? 'providers.vibe has no apiKey' : 'providers.vibe missing';
      keyFix = fixKey;
    } else {
      const { status } = await httpGet({
        url: `${configuredUrl.replace(/\/+$/, '')}/models`,
        headers: { authorization: `Bearer ${vibeEntry.apiKey}` },
      });
      // Only the bridge's own 200 confirms the key; any other answer leaves pi locked out.
      keyOk = status === 200;
      keyDetail =
        status === 200
          ? `apiKey accepted by ${configuredUrl}`
          : status === 401
            ? `apiKey rejected by ${configuredUrl} (401)`
            : `apiKey not confirmed: ${configuredUrl}/models answered ${status || 'nothing'}`;
      keyFix = keyOk ? null : status === 401 ? fixKey : 'Check providers.vibe.baseUrl: it must point to a PiBop model bridge.';
    }
  }
  checks.push({ name: 'pi provider key (models.json apiKey)', ok: keyOk, detail: keyDetail, fix: keyFix });

  return { ok: checks.every((c) => c.ok), piAgentDir, checks };
}

export { normalizePathForCompare };
