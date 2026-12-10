#!/usr/bin/env node
/**
 * Boot a staged server payload with its bundled Node runtime and wait for
 * /health. Used before a release artifact is uploaded so an ABI mismatch or a
 * missing migration fails the build instead of the installer.
 *
 *   node tool/smoke-server.mjs --server build/server-stage
 *
 * Options:
 *   --server <dir>  staged server directory (dist/, node_modules/, runtime/)
 *   --timeout <ms>  boot timeout, default 120000
 *   --keep          keep the temporary data directory (for debugging)
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function parseArgs(argv) {
  const args = { server: null, timeout: 120_000, keep: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--server') args.server = path.resolve(argv[++i]);
    else if (arg === '--timeout') args.timeout = Number(argv[++i]);
    else if (arg === '--keep') args.keep = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!args.server) throw new Error('--server is required');
  return args;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readPort(portFile, currentPort, fileSystem, onLog) {
  if (currentPort) return currentPort;
  if (!fileSystem.existsSync(portFile)) return null;
  const parsed = Number(fileSystem.readFileSync(portFile, 'utf8').trim());
  return logValidPort(parsed, onLog);
}

function logValidPort(port, onLog) {
  if (!Number.isInteger(port) || port <= 0) return null;
  onLog(`[smoke] server port ${port}`);
  return port;
}

function isHealthyStatus(status) {
  return status === 'ok' || status === 'degraded';
}

async function checkHealth(port, fetchImpl, onLog) {
  try {
    const response = await fetchImpl(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) return null;
    const body = await response.json();
    if (isHealthyStatus(body.status)) return body;
    onLog(`[smoke] health not ready: ${body.status}`);
  } catch {
    // Not listening yet, or the response is not valid JSON.
  }
  return null;
}

async function pollHealth(portFile, state, dependencies, onLog) {
  state.port = readPort(portFile, state.port, dependencies.fileSystem, onLog);
  if (!state.port) return null;
  const body = await checkHealth(state.port, dependencies.fetchImpl, onLog);
  if (body) return { port: state.port, body };
  return null;
}

async function waitForHealth(portFile, timeoutMs, onLog, injectedDependencies = {}) {
  const dependencies = {
    now: Date.now,
    fileSystem: fs,
    fetchImpl: fetch,
    sleepImpl: sleep,
    ...injectedDependencies,
  };
  const deadline = dependencies.now() + timeoutMs;
  const state = { port: null };

  while (dependencies.now() < deadline) {
    const health = await pollHealth(portFile, state, dependencies, onLog);
    if (health) return health;
    await dependencies.sleepImpl(250);
  }
  throw new Error(`server did not become healthy within ${timeoutMs} ms`);
}

function stop(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      resolve();
    }, 5000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try { child.kill('SIGTERM'); } catch { /* already gone */ }
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const serverDir = args.server;
  const entry = path.join(serverDir, 'dist', 'server.js');
  if (!fs.existsSync(entry)) throw new Error(`missing ${entry}`);

  const binary = path.join(
    serverDir,
    'runtime',
    process.platform === 'win32' ? 'node.exe' : 'node',
  );
  if (!fs.existsSync(binary)) throw new Error(`missing bundled runtime: ${binary}`);

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minierp-smoke-'));
  for (const dir of ['server', 'database', 'backups', 'uploads', 'logs']) {
    fs.mkdirSync(path.join(dataDir, dir), { recursive: true });
  }

  const portFile = path.join(dataDir, 'server.port');
  const pidFile = path.join(dataDir, 'server.pid');
  const env = {
    ...process.env,
    NODE_ENV: 'production',
    PORT: '0',
    HOST: '127.0.0.1',
    JWT_SECRET: 'smoke-only-jwt-secret-0123456789abcdef',
    DEFAULT_ADMIN_PASSWORD: 'Smoke-Test-Password-2026!',
    ALLOWED_ORIGINS: 'http://127.0.0.1',
    DATABASE_PATH: path.join(dataDir, 'database'),
    BACKUP_DIR: path.join(dataDir, 'backups'),
    UPLOADS_DIR: path.join(dataDir, 'uploads'),
    LOG_DIR: path.join(dataDir, 'logs'),
    SERVE_CLIENT: 'false',
    PORT_FILE: portFile,
    PID_FILE: pidFile,
  };
  delete env.MINIERP_PARENT_PID;

  const output = [];
  const onLog = (line) => {
    output.push(line);
    if (output.length > 200) output.shift();
  };

  console.log(`[smoke] starting ${binary} ${entry}`);
  const child = spawn(binary, [entry], {
    cwd: path.join(dataDir, 'server'),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => onLog(String(chunk)));
  child.stderr.on('data', (chunk) => onLog(String(chunk)));

  let failure = null;
  try {
    const health = await waitForHealth(portFile, args.timeout, onLog);
    if (!fs.existsSync(path.join(dataDir, 'database', 'erp.db'))) {
      throw new Error('database/erp.db was not created');
    }
    console.log(`[smoke] healthy: ${JSON.stringify(health.body).slice(0, 160)}`);
  } catch (error) {
    failure = error;
  } finally {
    await stop(child);
  }

  if (failure) {
    console.error(`[smoke] failed: ${failure.message}`);
    console.error('[smoke] last server output:');
    console.error(output.join(''));
    console.error(`[smoke] data dir kept at ${dataDir}`);
    process.exit(1);
  }

  if (!args.keep) fs.rmSync(dataDir, { recursive: true, force: true });
  console.log('[smoke] ok');
}

export { checkHealth, isHealthyStatus, parseArgs, readPort, waitForHealth };

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(`[smoke] failed: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  });
}
