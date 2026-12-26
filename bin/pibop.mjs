#!/usr/bin/env node
// PiBop CLI — install, manage, and run the PiBop bridges for `pi` + Mistral Vibe.

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_HOST,
  DEFAULT_MCP_PORT,
  DEFAULT_MODEL,
  DEFAULT_PORT,
  VERSION,
  resolvePiAgentDir,
} from '../src/pibop-shared.mjs';
import {
  REPO_ROOT,
  installPiBop,
  pidFilePath,
  runDoctor,
  serverStatus,
  startServer,
  stopServer,
  uninstallPiBop,
} from '../src/pibop-installer.mjs';

const isTTY = process.stdout.isTTY;
const c = {
  bold: (s) => (isTTY ? `\x1b[1m${s}\x1b[0m` : s),
  gold: (s) => (isTTY ? `\x1b[33m${s}\x1b[0m` : s),
  green: (s) => (isTTY ? `\x1b[32m${s}\x1b[0m` : s),
  red: (s) => (isTTY ? `\x1b[31m${s}\x1b[0m` : s),
  dim: (s) => (isTTY ? `\x1b[2m${s}\x1b[0m` : s),
};

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('-')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else if (arg === '-h') {
      flags.help = true;
    } else if (arg === '-v') {
      flags.version = true;
    } else {
      positional.push(arg);
    }
  }
  return { command: positional[0] || 'help', args: positional.slice(1), flags };
}

function printHelp() {
  console.log(`
${c.bold(c.gold('PiBop'))} v${VERSION} — ${c.dim('Cowboy Bebop-style bridge between pi and Mistral Vibe.')}
${c.dim('See you, space piboy.')}

${c.bold('Usage:')}
  pibop <command> [options]

${c.bold('Commands:')}
  install      Configure pi (mcp.json, models.json, settings.json), autostart & server
  uninstall    Remove PiBop from pi configs, stop server & remove autostart
  start        Start the local OpenAI-compatible model bridge in the background
  stop         Stop the background model bridge
  restart      Restart the background model bridge
  status       Show server health and status
  doctor       Verify Node, vibe-acp, pi configs, and local bridge health
  serve        Run the OpenAI-compatible model bridge in the foreground
  mcp          Run the MCP bridge in the foreground (stdio; add --http for streamable HTTP)
  help         Show this help message

${c.bold('Options (install / start / status / doctor):')}
  --port <n>          Local model server port (default: ${DEFAULT_PORT})
  --host <addr>       Local model server bind address (default: ${DEFAULT_HOST})
  --vibe-acp <path>   Explicit path to vibe-acp executable
  --pi-dir <dir>      Custom pi agent config directory (default: ~/.pi/agent)
  --cwd <dir>         Default working directory for Vibe sessions
  --default           Set the current Vibe catalog model as pi's default model (offline fallback: vibe/${DEFAULT_MODEL})
  --no-service        Skip registering OS login autostart service
  --no-start          Configure pi without starting the background server

${c.bold('Options for mcp:')}
  --http              Serve MCP over streamable HTTP instead of stdio
  --host <addr>       HTTP bind address (default: 127.0.0.1)
  --port <n>          HTTP port (default: ${DEFAULT_MCP_PORT})
  --path <path>       HTTP endpoint path (default: /mcp)
`);
}

function flagValue(flags, key) {
  const v = flags[key];
  return typeof v === 'string' ? v : undefined;
}

// `--port` as an integer in range, undefined when absent; anything else is a fatal error,
// since a bad port would otherwise end up in models.json and the launchers.
function portFlagValue(flags) {
  const v = flagValue(flags, 'port');
  if (v === undefined) return undefined;
  const text = v.trim();
  if (!/^[0-9]+$/.test(text) || Number(text) < 1 || Number(text) > 65535) {
    console.error(c.red(`pibop error: --port must be an integer between 1 and 65535 (got "${v}")`));
    process.exit(1);
  }
  return Number(text);
}

async function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));

  if (flags.version || command === 'version') {
    console.log(`pibop ${VERSION}`);
    return;
  }
  if (flags.help || command === 'help') {
    printHelp();
    return;
  }

  const commonOpts = {
    piAgentDir: flagValue(flags, 'pi-dir'),
    host: flagValue(flags, 'host'),
    port: portFlagValue(flags),
    vibeAcpPath: flagValue(flags, 'vibe-acp'),
    cwd: flagValue(flags, 'cwd'),
  };

  switch (command) {
    case 'install': {
      console.log(c.bold(c.gold('PiBop')) + ' — installing into pi...\n');
      const res = await installPiBop({
        ...commonOpts,
        setDefault: Boolean(flags.default),
        installService: !flags['no-service'],
        startServer: !flags['no-start'],
      });

      const mark = (ok) => (ok ? c.green('[ok]') : c.gold('[warn]'));
      console.log(`${mark(true)} pi config dir : ${res.piAgentDir}`);
      console.log(`${mark(true)} MCP bridge    : ${res.files.mcp.path} ${res.files.mcp.changed ? '(updated)' : '(up to date)'}`);
      console.log(`${mark(true)} Model catalog : ${res.files.models.path} ${res.files.models.changed ? '(updated)' : '(up to date)'} (${res.catalog.count} models, ${res.catalog.source})`);
      if (res.catalog.error) {
        console.log(`${mark(false)} Catalog discovery: ${res.catalog.error} (using static fallback)`);
      }
      console.log(`${mark(true)} Settings/ext  : ${res.files.settings.path} ${res.files.settings.changed ? '(updated)' : '(up to date)'}`);
      console.log(
        `${mark(res.vibeAcpFound)} vibe-acp      : ${res.vibeAcpPath}` +
          (res.vibeAcpFound ? '' : ' (not found on disk — install Mistral Vibe or set --vibe-acp)'),
      );
      if (res.service.installed) {
        console.log(`${mark(true)} Autostart     : ${res.service.kind} (${res.service.path})`);
      } else if (flags['no-service']) {
        console.log(`${c.dim('[skip]')} Autostart     : skipped (--no-service)`);
      } else {
        console.log(`${mark(false)} Autostart     : ${res.service.error || 'skipped'}`);
      }
      if (!flags['no-start']) {
        const up = Boolean(res.server.health?.ok);
        console.log(
          `${mark(up)} Model server  : http://${res.host}:${res.port}/v1 ` +
            (up ? '(healthy)' : `(failed to respond — inspect ${path.join(res.piAgentDir, 'pibop-server.log')})`),
        );
      }

      console.log('\n' + c.bold('Next steps:'));
      console.log(`  pi --model vibe/${res.catalog.defaultModel}`);
      console.log('  pibop doctor');
      console.log('\n' + c.dim('See you, space piboy.'));
      break;
    }

    case 'uninstall': {
      console.log(c.bold(c.gold('PiBop')) + ' — uninstalling from pi...\n');
      const res = await uninstallPiBop({
        piAgentDir: commonOpts.piAgentDir,
        removeService: !flags['no-service'],
      });
      console.log(`${c.green('[ok]')} Server stopped : ${res.stop.stopped ? `pid ${res.stop.pid}` : 'not running'}`);
      console.log(`${c.green('[ok]')} Autostart      : ${res.service.removed ? `removed (${res.service.path})` : 'none'}`);
      console.log(`${c.green('[ok]')} Configs cleaned: ${res.piAgentDir}`);
      break;
    }

    case 'start': {
      const res = await startServer(commonOpts);
      if (res.alreadyRunning) {
        console.log(c.green('PiBop model server is already running.'));
      } else if (res.health.ok) {
        console.log(c.green(`PiBop model server started (pid ${res.pid}).`));
      } else {
        console.error(c.red(`PiBop model server failed health check. See ${res.logPath}`));
        process.exitCode = 1;
      }
      break;
    }

    case 'stop': {
      const res = await stopServer(commonOpts);
      console.log(res.stopped ? c.green(`Stopped PiBop model server (pid ${res.pid}).`) : 'PiBop model server was not running.');
      break;
    }

    case 'restart': {
      await stopServer(commonOpts);
      const res = await startServer(commonOpts);
      if (res.health.ok) {
        console.log(c.green(`Restarted PiBop model server (pid ${res.pid}).`));
      } else {
        console.error(c.red(`PiBop model server failed to restart. See ${res.logPath}`));
        process.exitCode = 1;
      }
      break;
    }

    case 'status': {
      const s = await serverStatus(commonOpts);
      if (s.running) {
        console.log(`${c.green('RUNNING')}  http://${s.host}:${s.port}/v1`);
        if (s.pid) console.log(`  pid      : ${s.pid}`);
        if (s.health?.version) console.log(`  version  : ${s.health.version}`);
        if (s.health?.acpExe) console.log(`  vibe-acp : ${s.health.acpExe}`);
        if (Array.isArray(s.health?.models)) console.log(`  models   : ${s.health.models.join(', ')}`);
      } else {
        console.log(`${c.red('STOPPED')}  http://${s.host}:${s.port}/v1`);
        console.log(`  log      : ${s.logPath}`);
        process.exitCode = 1;
      }
      break;
    }

    case 'doctor': {
      const report = await runDoctor(commonOpts);
      console.log(c.bold(c.gold('PiBop Doctor')) + ` (${report.piAgentDir})\n`);
      for (const check of report.checks) {
        const badge = check.ok ? c.green('[PASS]') : c.red('[FAIL]');
        console.log(`${badge} ${check.name}: ${check.detail}`);
        if (check.fix) console.log(`       ${c.dim('Fix: ' + check.fix)}`);
      }
      if (!report.ok) process.exitCode = 1;
      break;
    }

    case 'serve': {
      if (commonOpts.host) process.env.VIBE_MODEL_HOST = commonOpts.host;
      if (commonOpts.port) process.env.VIBE_MODEL_PORT = String(commonOpts.port);
      if (commonOpts.vibeAcpPath) process.env.VIBE_ACP_EXE = commonOpts.vibeAcpPath;
      if (commonOpts.cwd) process.env.VIBE_BRIDGE_CWD = commonOpts.cwd;
      // Foreground, but `pibop status`/`stop` should still find it.
      process.env.PIBOP_PID_FILE = pidFilePath(commonOpts.piAgentDir || resolvePiAgentDir());
      await import(pathToFileURL(path.join(REPO_ROOT, 'src', 'pibop-openai-bridge.mjs')).href);
      break;
    }

    case 'mcp': {
      if (commonOpts.vibeAcpPath) process.env.VIBE_ACP_EXE = commonOpts.vibeAcpPath;
      if (commonOpts.cwd) process.env.VIBE_BRIDGE_CWD = commonOpts.cwd;
      if (flags.http) {
        process.env.PIBOP_MCP_HTTP = '1';
        if (commonOpts.host) process.env.PIBOP_MCP_HOST = commonOpts.host;
        if (commonOpts.port) process.env.PIBOP_MCP_PORT = String(commonOpts.port);
        if (flagValue(flags, 'path')) process.env.PIBOP_MCP_PATH = flagValue(flags, 'path');
      }
      await import(pathToFileURL(path.join(REPO_ROOT, 'src', 'pibop-mcp-bridge.mjs')).href);
      break;
    }

    default:
      console.error(c.red(`Unknown command: ${command}`));
      printHelp();
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(c.red('pibop error:'), err.message);
  process.exit(1);
});
