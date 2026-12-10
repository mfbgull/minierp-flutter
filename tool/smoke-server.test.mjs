import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isHealthyStatus, parseArgs, readPort, runSmoke, waitForHealth,
} from './smoke-server.mjs';

function fakeFs(portFile, value) {
  return {
    existsSync: (file) => file === portFile && value !== null,
    readFileSync: () => value,
  };
}

function fakeClock() {
  let current = 0;
  return {
    now: () => current,
    sleepImpl: async (ms) => { current += ms; },
  };
}

function response(status, body, ok = true) {
  return { ok, json: async () => body, status };
}

test('parseArgs keeps required server and timeout defaults', () => {
  assert.equal(parseArgs(['--server', 'build/server-stage']).timeout, 120_000);
  assert.equal(parseArgs(['--server', '.', '--timeout', '250', '--keep']).timeout, 250);
  assert.throws(() => parseArgs([]), /--server is required/);
  assert.throws(() => parseArgs(['--server', '.', '--unknown']), /Unknown argument/);
});

test('readPort ignores missing or invalid files and logs a valid port once', () => {
  const log = [];
  assert.equal(readPort('/port', null, fakeFs('/port', null), (line) => log.push(line)), null);
  assert.equal(readPort('/port', null, fakeFs('/port', '0'), () => {}), null);
  assert.equal(readPort('/port', null, fakeFs('/port', 'not-a-port'), () => {}), null);
  const port = readPort('/port', null, fakeFs('/port', '4567'), (line) => log.push(line));
  assert.equal(port, 4567);
  assert.equal(readPort('/port', port, fakeFs('/port', '9999'), (line) => log.push(line)), 4567);
  assert.deepEqual(log, ['[smoke] server port 4567']);
});

test('accepts ok and degraded statuses only', () => {
  assert.equal(isHealthyStatus('ok'), true);
  assert.equal(isHealthyStatus('degraded'), true);
  assert.equal(isHealthyStatus('starting'), false);
});

test('waits for the port file, retries fetch errors, then returns healthy response', async () => {
  const clock = fakeClock();
  const logged = [];
  let exists = false;
  let attempts = 0;
  const result = await waitForHealth('/port', 1000, (line) => logged.push(line), {
    ...clock,
    fileSystem: { existsSync: () => exists, readFileSync: () => '4321' },
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('not listening');
      return response(200, { status: 'ok' });
    },
    sleepImpl: async (ms) => {
      if (clock.now() === 0) exists = true;
      await clock.sleepImpl(ms);
    },
  });
  assert.deepEqual(result, { port: 4321, body: { status: 'ok' } });
  assert.equal(attempts, 2);
  assert.deepEqual(logged, ['[smoke] server port 4321']);
});

test('accepts degraded health and logs not-ready statuses', async () => {
  const clock = fakeClock();
  const logged = [];
  let attempts = 0;
  const result = await waitForHealth('/port', 1000, (line) => logged.push(line), {
    ...clock,
    fileSystem: fakeFs('/port', '4322'),
    fetchImpl: async () => {
      attempts += 1;
      return attempts === 1
        ? response(200, { status: 'starting' })
        : response(200, { status: 'degraded' });
    },
  });
  assert.deepEqual(result, { port: 4322, body: { status: 'degraded' } });
  assert.deepEqual(logged, [
    '[smoke] server port 4322',
    '[smoke] health not ready: starting',
  ]);
});

test('retries non-OK and invalid JSON responses', async () => {
  const clock = fakeClock();
  let attempts = 0;
  const result = await waitForHealth('/port', 1000, () => {}, {
    ...clock,
    fileSystem: fakeFs('/port', '4323'),
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) return response(503, { status: 'ok' }, false);
      if (attempts === 2) return { ok: true, json: async () => { throw new Error('bad json'); } };
      return response(200, { status: 'ok' });
    },
  });
  assert.equal(result.port, 4323);
  assert.equal(attempts, 3);
});

function createFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-server-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const server = path.join(root, 'payload');
  fs.mkdirSync(path.join(server, 'dist'), { recursive: true });
  fs.mkdirSync(path.join(server, 'runtime'), { recursive: true });
  fs.writeFileSync(path.join(server, 'dist', 'server.js'), '');
  fs.writeFileSync(path.join(server, 'runtime', 'node'), '');
  return { root, server };
}

function fakeChild() {
  return { stdout: new EventEmitter(), stderr: new EventEmitter() };
}

function fakeLogger() {
  return { logs: [], errors: [], log(...args) { this.logs.push(args.join(' ')); }, error(...args) { this.errors.push(args.join(' ')); } };
}

test('runSmoke removes data after success and keeps it when requested', async (t) => {
  const { root, server } = createFixture(t);
  for (const keep of [false, true]) {
    const logger = fakeLogger();
    let dataDir;
    let stopped = 0;
    const child = fakeChild();
    child.stdout.emit('data', Buffer.from('startup output'));
    const result = await runSmoke({ server, timeout: 20, keep }, {
      temp: () => root,
      spawnImpl: (_binary, _args, options) => {
        dataDir = path.dirname(options.env.DATABASE_PATH);
        assert.equal(options.cwd, path.join(dataDir, 'server'));
        assert.equal(options.env.NODE_ENV, 'production');
        assert.equal(options.env.PORT, '0');
        assert.equal(options.env.HOST, '127.0.0.1');
        assert.equal(options.env.EXISTING, 'kept');
        assert.equal('MINIERP_PARENT_PID' in options.env, false);
        assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe']);
        fs.writeFileSync(path.join(options.env.DATABASE_PATH, 'erp.db'), '');
        return child;
      },
      healthCheck: async () => ({ port: 4321, body: { status: 'ok' } }),
      stopImpl: async () => { stopped += 1; },
      logger,
      env: { MINIERP_PARENT_PID: '123', EXISTING: 'kept' },
    });
    assert.equal(result, true);
    assert.equal(stopped, 1);
    assert.equal(fs.existsSync(dataDir), keep);
    assert.equal(logger.logs.at(-1), '[smoke] ok');
  }
});

test('runSmoke preserves diagnostics and temp data after health failure, then stops child', async (t) => {
  const { root, server } = createFixture(t);
  const logger = fakeLogger();
  let dataDir;
  let stopped = 0;
  const child = fakeChild();
  const result = await runSmoke({ server, timeout: 20, keep: false }, {
    temp: () => root,
    spawnImpl: (_binary, _args, options) => {
      dataDir = path.dirname(options.env.DATABASE_PATH);
      queueMicrotask(() => child.stderr.emit('data', Buffer.from('server boot failed')));
      return child;
    },
    healthCheck: async () => { throw new Error('server did not become healthy within 20 ms'); },
    stopImpl: async () => { stopped += 1; },
    logger,
  });
  assert.equal(result, false);
  assert.equal(stopped, 1);
  assert.equal(fs.existsSync(dataDir), true);
  assert.deepEqual(logger.errors, [
    '[smoke] failed: server did not become healthy within 20 ms',
    '[smoke] last server output:',
    'server boot failed',
    `[smoke] data dir kept at ${dataDir}`,
  ]);
});

test('runSmoke stops child and keeps diagnostics when database creation fails', async (t) => {
  const { root, server } = createFixture(t);
  const logger = fakeLogger();
  let stopped = false;
  const result = await runSmoke({ server, timeout: 20, keep: true }, {
    temp: () => root,
    spawnImpl: () => fakeChild(),
    healthCheck: async () => ({ port: 4321, body: { status: 'ok' } }),
    stopImpl: async () => { stopped = true; },
    logger,
  });
  assert.equal(result, false);
  assert.equal(stopped, true);
  assert.match(logger.errors[0], /database\/erp\.db was not created/);
});

test('times out with the existing error text', async () => {
  const clock = fakeClock();
  let attempts = 0;
  await assert.rejects(waitForHealth('/port', 500, () => {}, {
    ...clock,
    fileSystem: fakeFs('/port', '4324'),
    fetchImpl: async () => {
      attempts += 1;
      return response(200, { status: 'starting' });
    },
  }), /server did not become healthy within 500 ms/);
  assert.equal(attempts, 2);
});
