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

function smokeOptions() {
  return {
    '--server': { key: 'server', parse: (value) => path.resolve(value) },
    '--timeout': { key: 'timeout', parse: Number },
    '--keep': { key: 'keep', parse: () => true, flag: true },
  };
}

function parseOption(argv, index, args, options) {
  const option = options[argv[index]];
  if (!option) throw new Error(`Unknown argument: ${argv[index]}`);
  args[option.key] = option.parse(option.flag ? undefined : argv[index + 1]);
  return index + Number(!option.flag);
}

function parseArgs(argv) {
  const args = { server: null, timeout: 120_000, keep: false };
  const options = smokeOptions();
  for (let i = 0; i < argv.length; i += 1) i += parseOption(argv, i, args, options);
  return requireServer(args);
}

function requireServer(args) {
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

function validatePayload(serverDir, fileSystem = fs, pathImpl = path, platform = process.platform) {
  const entry = pathImpl.join(serverDir, 'dist', 'server.js');
  if (!fileSystem.existsSync(entry)) throw new Error(`missing ${entry}`);
  const binary = pathImpl.join(serverDir, 'runtime', platform === 'win32' ? 'node.exe' : 'node');
  if (!fileSystem.existsSync(binary)) throw new Error(`missing bundled runtime: ${binary}`);
  return { entry, binary };
}

function prepareSmokeData(dataDir, fileSystem = fs, pathImpl = path) {
  for (const dir of ['server', 'database', 'backups', 'uploads', 'logs']) {
    fileSystem.mkdirSync(pathImpl.join(dataDir, dir), { recursive: true });
  }
  return {
    portFile: pathImpl.join(dataDir, 'server.port'),
    pidFile: pathImpl.join(dataDir, 'server.pid'),
  };
}

function createServerEnv(dataDir, portFile, pidFile, inheritedEnv = process.env, pathImpl = path) {
  const env = {
    ...inheritedEnv,
    NODE_ENV: 'production',
    PORT: '0',
    HOST: '127.0.0.1',
    JWT_SECRET: 'smoke-only-jwt-secret-0123456789abcdef',
    DEFAULT_ADMIN_PASSWORD: 'Smoke-Test-Password-2026!',
    ALLOWED_ORIGINS: 'http://127.0.0.1',
    DATABASE_PATH: pathImpl.join(dataDir, 'database'),
    BACKUP_DIR: pathImpl.join(dataDir, 'backups'),
    UPLOADS_DIR: pathImpl.join(dataDir, 'uploads'),
    LOG_DIR: pathImpl.join(dataDir, 'logs'),
    SERVE_CLIENT: 'false',
    PORT_FILE: portFile,
    PID_FILE: pidFile,
  };
  delete env.MINIERP_PARENT_PID;
  return env;
}

function captureOutput(maxLines = 200) {
  const lines = [];
  return {
    add(chunk) {
      lines.push(String(chunk));
      if (lines.length > maxLines) lines.shift();
    },
    text: () => lines.join(''),
  };
}

function startServer(binary, entry, dataDir, env, onLog, spawnImpl = spawn, pathImpl = path) {
  const child = spawnImpl(binary, [entry], {
    cwd: pathImpl.join(dataDir, 'server'),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', onLog);
  child.stderr.on('data', onLog);
  return child;
}

async function checkStagedServer(portFile, timeout, dataDir, onLog, fileSystem = fs, pathImpl = path, healthCheck = waitForHealth) {
  const health = await healthCheck(portFile, timeout, onLog);
  if (!fileSystem.existsSync(pathImpl.join(dataDir, 'database', 'erp.db'))) {
    throw new Error('database/erp.db was not created');
  }
  return health;
}

async function runServerCheck(child, portFile, timeout, dataDir, onLog, dependencies = {}) {
  try {
    return {
      health: await checkStagedServer(
        portFile, timeout, dataDir, onLog,
        dependencies.fileSystem, dependencies.pathImpl, dependencies.healthCheck,
      ),
      failure: null,
    };
  } catch (failure) {
    return { health: null, failure };
  } finally {
    await (dependencies.stopImpl ?? stop)(child);
  }
}

function smokeRuntime(dependencies) {
  return Object.assign({
    fileSystem: fs,
    pathImpl: path,
    temp: os.tmpdir,
    spawnImpl: spawn,
    logger: console,
  }, dependencies);
}

function createSmokeContext(args, dependencies, runtime) {
  const { fileSystem, pathImpl } = runtime;
  const { entry, binary } = validatePayload(args.server, fileSystem, pathImpl, dependencies.platform);
  const dataDir = fileSystem.mkdtempSync(pathImpl.join(runtime.temp(), 'minierp-smoke-'));
  const { portFile, pidFile } = prepareSmokeData(dataDir, fileSystem, pathImpl);
  const env = createServerEnv(dataDir, portFile, pidFile, dependencies.env, pathImpl);
  const output = captureOutput();
  const onLog = (line) => output.add(line);
  return { args, dataDir, entry, binary, portFile, output, onLog, env };
}

function prepareSmokeRun(args, dependencies) {
  const runtime = smokeRuntime(dependencies);
  const context = createSmokeContext(args, dependencies, runtime);
  runtime.logger.log(`[smoke] starting ${context.binary} ${context.entry}`);
  context.child = startServer(
    context.binary, context.entry, context.dataDir, context.env, context.onLog,
    runtime.spawnImpl, runtime.pathImpl,
  );
  return {
    ...context,
    ...runtime,
    checkDependencies: {
      fileSystem: runtime.fileSystem,
      pathImpl: runtime.pathImpl,
      healthCheck: dependencies.healthCheck,
      stopImpl: dependencies.stopImpl,
    },
  };
}

function finishSmokeRun(context, result) {
  if (result.failure) {
    reportFailure(result.failure, context.output.text(), context.dataDir, context.logger);
    return false;
  }

  context.logger.log(`[smoke] healthy: ${JSON.stringify(result.health.body).slice(0, 160)}`);
  if (!context.args.keep) context.fileSystem.rmSync(context.dataDir, { recursive: true, force: true });
  context.logger.log('[smoke] ok');
  return true;
}

async function runSmoke(args, dependencies = {}) {
  const context = prepareSmokeRun(args, dependencies);
  const result = await runServerCheck(
    context.child, context.portFile, args.timeout, context.dataDir, context.onLog,
    context.checkDependencies,
  );
  return finishSmokeRun(context, result);
}

function reportFailure(failure, output, dataDir, logger = console) {
  logger.error(`[smoke] failed: ${failure.message}`);
  logger.error('[smoke] last server output:');
  logger.error(output);
  logger.error(`[smoke] data dir kept at ${dataDir}`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!await runSmoke(args)) process.exit(1);
}

export {
  checkHealth, createServerEnv, isHealthyStatus, parseArgs, readPort,
  runSmoke, runServerCheck, waitForHealth,
};

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(`[smoke] failed: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  });
}
