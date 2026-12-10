import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from './stage-server.mjs';

const SCRIPT = fileURLToPath(new URL('./stage-server.mjs', import.meta.url));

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
