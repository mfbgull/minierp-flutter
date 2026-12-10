import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseArgs, prunePrebuildDirectories, shouldCopyDistEntry, stagePayload, stageRuntime,
} from './stage-server.mjs';

const SCRIPT = fileURLToPath(new URL('./stage-server.mjs', import.meta.url));

function runtimeFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-runtime-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const temp = path.join(root, 'temp');
  const out = path.join(root, 'payload');
  fs.mkdirSync(temp);
  fs.mkdirSync(out);
  return { root, temp, out };
}

function runtimeDownload(artifact, checksum) {
  const archive = Buffer.from('runtime archive fixture');
  const sha = createHash('sha256').update(archive).digest('hex');
  const urls = [];
  return {
    archive,
    urls,
    fetchImpl: async (url) => {
      urls.push(url);
      if (url.endsWith('SHASUMS256.txt')) {
        return { ok: true, text: async () => checksum ? `${sha}  ${artifact}\n` : 'other-checksum  other-file\n' };
      }
      return { ok: true, arrayBuffer: async () => archive };
    },
    sha,
  };
}

test('stageRuntime installs the verified runtime, permissions and license, then removes temp files', async (t) => {
  const { temp, out } = runtimeFixture(t);
  const artifact = 'node-v24.1.0-linux-x64.tar.xz';
  const download = runtimeDownload(artifact, true);
  const log = [];
  const result = await stageRuntime(out, '24.1.0', {
    platform: 'linux', arch: 'x64', tempDir: temp,
    fetchImpl: download.fetchImpl,
    extractImpl: (_archive, workDir) => {
      const extracted = path.join(workDir, 'node-v24.1.0-linux-x64');
      fs.mkdirSync(path.join(extracted, 'bin'), { recursive: true });
      fs.writeFileSync(path.join(extracted, 'bin', 'node'), 'runtime binary');
      fs.writeFileSync(path.join(extracted, 'LICENSE'), 'Node license');
      return path.basename(extracted);
    },
    log: (message) => log.push(message),
  });

  const binary = path.join(out, 'runtime', 'node');
  assert.equal(result, binary);
  assert.equal(fs.readFileSync(binary, 'utf8'), 'runtime binary');
  assert.equal(fs.statSync(binary).mode & 0o777, 0o755);
  assert.equal(fs.readFileSync(path.join(out, 'runtime', 'LICENSE'), 'utf8'), 'Node license');
  assert.deepEqual(fs.readdirSync(temp), []);
  assert.deepEqual(download.urls, [
    'https://nodejs.org/dist/v24.1.0/node-v24.1.0-linux-x64.tar.xz',
    'https://nodejs.org/dist/v24.1.0/SHASUMS256.txt',
  ]);
  assert.deepEqual(log, [
    `[stage] downloading ${artifact}`,
    '[stage] runtime 24.1.0 (linux-x64) staged',
  ]);
});

test('stageRuntime stages the Windows executable without applying Unix permissions', async (t) => {
  const { temp, out } = runtimeFixture(t);
  const artifact = 'node-v24.1.0-win-x64.zip';
  const download = runtimeDownload(artifact, true);
  const result = await stageRuntime(out, '24.1.0', {
    platform: 'win32', arch: 'x64', tempDir: temp,
    fetchImpl: download.fetchImpl,
    extractImpl: (_archive, workDir) => {
      const extracted = path.join(workDir, 'node-v24.1.0-win-x64');
      fs.mkdirSync(extracted, { recursive: true });
      fs.writeFileSync(path.join(extracted, 'node.exe'), 'windows runtime');
      return path.basename(extracted);
    },
    log: () => {},
  });

  assert.equal(result, path.join(out, 'runtime', 'node.exe'));
  assert.equal(fs.readFileSync(result, 'utf8'), 'windows runtime');
  assert.equal(download.urls[0], 'https://nodejs.org/dist/v24.1.0/node-v24.1.0-win-x64.zip');
  assert.deepEqual(fs.readdirSync(temp), []);
});

test('stageRuntime rejects a missing checksum and still cleans its temporary directory', async (t) => {
  const { temp, out } = runtimeFixture(t);
  const artifact = 'node-v24.1.0-linux-x64.tar.xz';
  const download = runtimeDownload(artifact, false);

  await assert.rejects(stageRuntime(out, '24.1.0', {
    platform: 'linux', arch: 'x64', tempDir: temp,
    fetchImpl: download.fetchImpl,
    extractImpl: () => { throw new Error('must not extract'); },
    log: () => {},
  }), new RegExp(`no checksum for ${artifact}`));
  assert.deepEqual(fs.readdirSync(temp), []);
});

test('stageRuntime rejects a checksum mismatch and cleans its temporary directory', async (t) => {
  const { temp, out } = runtimeFixture(t);
  const artifact = 'node-v24.1.0-linux-x64.tar.xz';
  const download = runtimeDownload(artifact, true);
  const fetchImpl = async (url) => {
    const response = await download.fetchImpl(url);
    if (url.endsWith('SHASUMS256.txt')) {
      return { ...response, text: async () => `0000  ${artifact}\n` };
    }
    return response;
  };

  await assert.rejects(stageRuntime(out, '24.1.0', {
    platform: 'linux', arch: 'x64', tempDir: temp, fetchImpl,
    extractImpl: () => { throw new Error('must not extract'); },
    log: () => {},
  }), /checksum mismatch/);
  assert.deepEqual(fs.readdirSync(temp), []);
});

test('stageRuntime rejects an archive without a Node root and cleans temporary files', async (t) => {
  const { temp, out } = runtimeFixture(t);
  const artifact = 'node-v24.1.0-linux-x64.tar.xz';
  const download = runtimeDownload(artifact, true);

  await assert.rejects(stageRuntime(out, '24.1.0', {
    platform: 'linux', arch: 'x64', tempDir: temp,
    fetchImpl: download.fetchImpl,
    extractImpl: () => undefined,
    log: () => {},
  }), /could not find extracted Node/);
  assert.deepEqual(fs.readdirSync(temp), []);
});

test('stageRuntime cleans its temporary directory when extraction fails', async (t) => {
  const { temp, out } = runtimeFixture(t);
  const download = runtimeDownload('node-v24.1.0-linux-x64.tar.xz', true);

  await assert.rejects(stageRuntime(out, '24.1.0', {
    platform: 'linux', arch: 'x64', tempDir: temp,
    fetchImpl: download.fetchImpl,
    extractImpl: () => { throw new Error('tar failed'); },
    log: () => {},
  }), /tar failed/);
  assert.deepEqual(fs.readdirSync(temp), []);
});

test('prebuild pruning leaves a missing prebuild directory unchanged', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-prebuild-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const prebuilds = path.join(root, 'prebuilds');

  assert.doesNotThrow(() => prunePrebuildDirectories(prebuilds, path.join(prebuilds, 'linux-x64', 'bcrypt.node')));
  assert.equal(fs.existsSync(prebuilds), false);
});

test('prebuild pruning keeps only the selected target binary', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-prebuild-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const prebuilds = path.join(root, 'prebuilds');
  const selectedDir = path.join(prebuilds, 'linux-x64');
  const foreignDir = path.join(prebuilds, 'darwin-arm64');
  fs.mkdirSync(selectedDir, { recursive: true });
  fs.mkdirSync(foreignDir, { recursive: true });
  const selected = path.join(selectedDir, 'bcrypt.glibc.node');
  fs.writeFileSync(selected, 'keep');
  fs.writeFileSync(path.join(selectedDir, 'bcrypt.musl.node'), 'remove');
  fs.writeFileSync(path.join(foreignDir, 'bcrypt.node'), 'remove');

  prunePrebuildDirectories(prebuilds, selected);

  assert.deepEqual(fs.readdirSync(selectedDir), ['bcrypt.glibc.node']);
  assert.equal(fs.existsSync(foreignDir), false);
  assert.equal(fs.readFileSync(selected, 'utf8'), 'keep');
});

function stagedArgs(overrides = {}) {
  return {
    dist: 'compiled', out: 'payload', nodeVersion: '24.1.0',
    skipNpm: false, skipRuntime: false, ...overrides,
  };
}

function recordingSteps(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-coordinator-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const calls = [];
  const step = (name, result) => (...args) => {
    calls.push([name, ...args]);
    return result;
  };
  return {
    root, calls,
    removeOutput: step('removeOutput'),
    createOutput: step('createOutput'),
    copyDist: step('copyDist'),
    copyPackageFiles: step('copyPackageFiles'),
    installProductionDeps: step('installProductionDeps'),
    pruneBcryptPrebuilds: step('pruneBcryptPrebuilds'),
    stageRuntime: step('stageRuntime', Promise.resolve()),
    smokeNativeModules: step('smokeNativeModules'),
    directorySize: step('directorySize', 1024 * 1024),
    log: step('log'),
  };
}

test('stagePayload preserves the complete operation order and ready message', async (t) => {
  const steps = recordingSteps(t);
  const args = stagedArgs({ out: path.join(steps.root, 'payload') });

  const result = await stagePayload(args, steps);

  assert.equal(result, args.out);
  assert.deepEqual(steps.calls.map(([name]) => name), [
    'removeOutput', 'createOutput', 'copyDist', 'copyPackageFiles',
    'installProductionDeps', 'pruneBcryptPrebuilds', 'stageRuntime',
    'smokeNativeModules', 'directorySize', 'log',
  ]);
  assert.deepEqual(steps.calls.at(-1), [
    'log', `[stage] ready: ${args.out} (1.0 MB, node 24.1.0)`,
  ]);
});

test('stagePayload honors both skip flags and still copies and reports output', async (t) => {
  const steps = recordingSteps(t);
  const args = stagedArgs({ out: path.join(steps.root, 'payload'), skipNpm: true, skipRuntime: true });

  await stagePayload(args, steps);

  assert.deepEqual(steps.calls.map(([name]) => name), [
    'removeOutput', 'createOutput', 'copyDist', 'copyPackageFiles', 'directorySize', 'log',
  ]);
});

test('stagePayload stops after a failed dependency install', async (t) => {
  const steps = recordingSteps(t);
  steps.installProductionDeps = (...args) => {
    steps.calls.push(['installProductionDeps', ...args]);
    throw new Error('npm install failed');
  };

  await assert.rejects(stagePayload(stagedArgs({ out: steps.root }), steps), /npm install failed/);
  assert.deepEqual(steps.calls.map(([name]) => name), [
    'removeOutput', 'createOutput', 'copyDist', 'copyPackageFiles', 'installProductionDeps',
  ]);
});

test('stagePayload removes the previous output before creating a clean directory', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-output-reset-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const out = path.join(root, 'payload');
  fs.mkdirSync(out);
  fs.writeFileSync(path.join(out, 'stale'), 'old');

  await stagePayload(stagedArgs({ out, skipNpm: true, skipRuntime: true }), {
    ...{
      copyDist: () => {}, copyPackageFiles: () => {}, directorySize: () => 0, log: () => {},
    },
  });

  assert.deepEqual(fs.readdirSync(out), []);
});

test('copy filter keeps the root, runtime migrations, and ordinary runtime files', () => {
  const dist = path.resolve('compiled');
  assert.equal(shouldCopyDistEntry(dist, dist), true);
  assert.equal(shouldCopyDistEntry(path.join(dist, 'src', 'migrations', '001.js'), dist), true);
  assert.equal(shouldCopyDistEntry(path.join(dist, 'src', 'server.js'), dist), true);
});

test('copy filter excludes redundant migrations, tests, maps, and TypeScript', () => {
  const dist = path.resolve('compiled');
  for (const filename of [
    path.join(dist, 'migrations', '001.js'),
    path.join(dist, 'src', '__tests__'),
    path.join(dist, 'src', '__tests__', 'fixture.js'),
    path.join(dist, 'src', 'server.js.map'),
    path.join(dist, 'src', 'server.ts'),
  ]) {
    assert.equal(shouldCopyDistEntry(filename, dist), false, filename);
  }
});

test('parseArgs preserves default paths and runtime version', () => {
  const args = parseArgs(['--out', 'build/server-stage']);
  assert.equal(args.dist, path.resolve('server/dist'));
  assert.equal(args.out, path.resolve('build/server-stage'));
  assert.equal(args.nodeVersion, process.versions.node);
  assert.equal(args.skipNpm, false);
  assert.equal(args.skipRuntime, false);
});

test('parseArgs resolves explicit paths and applies boolean options', () => {
  assert.deepEqual(parseArgs([
    '--dist', 'compiled', '--out', 'payload', '--node-version', '24.1.0',
    '--skip-npm', '--skip-runtime',
  ]), {
    dist: path.resolve('compiled'),
    out: path.resolve('payload'),
    nodeVersion: '24.1.0',
    skipNpm: true,
    skipRuntime: true,
  });
});

test('parseArgs rejects missing output and unknown arguments', () => {
  assert.throws(() => parseArgs([]), /--out is required/);
  assert.throws(() => parseArgs(['--out', 'payload', '--bogus']), /Unknown argument: --bogus/);
  assert.throws(() => parseArgs(['--out', 'payload', '--dist']), /The "paths\[0\]" argument must be of type string/);
});

test('the CLI help keeps the documented options and exits successfully', () => {
  const result = spawnSync(process.execPath, [SCRIPT, '--help'], { encoding: 'utf8' });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /--node-version/);
  assert.match(result.stdout, /--skip-npm/);
  assert.match(result.stdout, /--skip-runtime/);
});

test('the CLI reports a missing required --out with exit code 1', () => {
  const result = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--out is required/);
});
