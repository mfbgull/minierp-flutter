#!/usr/bin/env node
/**
 * Build a self-contained server payload for a release artifact.
 *
 *   node tool/stage-server.mjs --dist server/dist --out build/server-stage
 *
 * The payload contains the compiled server, production node_modules built for
 * the current OS, and a Node runtime whose ABI matches them. Run this on each
 * target OS (Linux, Windows, macOS x64/arm64); dist is platform-independent,
 * but better-sqlite3 and bcrypt are not.
 *
 * Options:
 *   --dist <dir>           compiled server directory (default: server/dist)
 *   --out <dir>            output payload directory (required)
 *   --node-version <x.y.z> runtime version (default: the running Node)
 *   --skip-npm             reuse node_modules already present in --out
 *   --skip-runtime         do not download a Node runtime
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const TOOL_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TOOL_DIR, '..');

function printHelp() {
  console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0]);
  process.exit(0);
}

const ARGUMENT_OPTIONS = {
  '--dist': { takesValue: true, apply: (args, value) => { args.dist = path.resolve(value); } },
  '--out': { takesValue: true, apply: (args, value) => { args.out = path.resolve(value); } },
  '--node-version': { takesValue: true, apply: (args, value) => { args.nodeVersion = value; } },
  '--skip-npm': { takesValue: false, apply: (args) => { args.skipNpm = true; } },
  '--skip-runtime': { takesValue: false, apply: (args) => { args.skipRuntime = true; } },
  '--help': { takesValue: false, apply: printHelp },
  '-h': { takesValue: false, apply: printHelp },
};

function parseArgument(argv, index, args) {
  const option = argv[index];
  const definition = ARGUMENT_OPTIONS[option];
  if (!definition) throw new Error(`Unknown argument: ${option}`);
  definition.apply(args, argv[index + 1]);
  return index + Number(definition.takesValue);
}

function parseArgs(argv) {
  const args = {
    dist: path.join(REPO_ROOT, 'server', 'dist'),
    out: null,
    nodeVersion: process.versions.node,
    skipNpm: false,
    skipRuntime: false,
  };
  for (let i = 0; i < argv.length; i += 1) i = parseArgument(argv, i, args);
  if (!args.out) throw new Error('--out is required');
  return args;
}

function rmrf(target) {
  fs.rmSync(target, { recursive: true, force: true });
}

function isRedundantMigration(rel) {
  // Runtime reads dist/src/migrations. The top-level copy is redundant.
  return rel === 'migrations' || rel.startsWith(`migrations${path.sep}`);
}

function isTestSource(rel) {
  const tests = path.join('src', '__tests__');
  return rel === tests || rel.startsWith(`${tests}${path.sep}`);
}

function isSourceArtifact(rel) {
  return rel.endsWith('.map') || rel.endsWith('.ts');
}

function shouldCopyDistEntry(src, distDir) {
  const rel = path.relative(distDir, src);
  return !rel || (!isRedundantMigration(rel) && !isTestSource(rel) && !isSourceArtifact(rel));
}

function copyDist(distDir, outDir) {
  const entry = path.join(distDir, 'server.js');
  if (!fs.existsSync(entry)) {
    throw new Error(`compiled entry missing: ${entry} (run "npm run build" in server/)`);
  }

  const dest = path.join(outDir, 'dist');
  fs.cpSync(distDir, dest, {
    recursive: true,
    filter: (src) => shouldCopyDistEntry(src, distDir),
  });

  if (!fs.existsSync(path.join(dest, 'src', 'migrations'))) {
    throw new Error('dist/src/migrations is missing; the server cannot migrate on boot');
  }
}

function copyPackageFiles(outDir) {
  const packageJson = path.join(REPO_ROOT, 'server', 'package.json');
  const lock = path.join(REPO_ROOT, 'server', 'package-lock.json');
  fs.copyFileSync(packageJson, path.join(outDir, 'package.json'));
  fs.copyFileSync(lock, path.join(outDir, 'package-lock.json'));
}

function installProductionDeps(outDir) {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  console.log('[stage] npm ci --omit=dev');
  execFileSync(npm, ['ci', '--omit=dev', '--no-audit', '--no-fund'], {
    cwd: outDir,
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: process.env,
  });
}

function pruneTargetFiles(targetDir, selected, fileSystem, remove) {
  for (const file of fileSystem.readdirSync(targetDir)) {
    const binary = path.join(targetDir, file);
    if (binary !== selected) remove(binary);
  }
}

function prunePrebuildTargets(prebuilds, selected, fileSystem, remove) {
  const selectedDir = path.dirname(selected);
  for (const target of fileSystem.readdirSync(prebuilds)) {
    const targetDir = path.join(prebuilds, target);
    if (targetDir === selectedDir) pruneTargetFiles(targetDir, selected, fileSystem, remove);
    else remove(targetDir);
  }
}

export function prunePrebuildDirectories(prebuilds, selected, dependencies = {}) {
  const fileSystem = dependencies.fileSystem ?? fs;
  const remove = dependencies.remove ?? rmrf;
  if (!fileSystem.existsSync(prebuilds)) return;
  prunePrebuildTargets(prebuilds, selected, fileSystem, remove);
}

export function pruneBcryptPrebuilds(outDir) {
  const require = createRequire(path.join(outDir, 'package.json'));
  const bcryptDir = path.dirname(require.resolve('bcrypt/package.json'));
  const bcryptRequire = createRequire(path.join(bcryptDir, 'package.json'));
  const selected = bcryptRequire('node-gyp-build').path(bcryptDir);
  // Keep only the platform/libc binary that bcrypt's loader selects.
  prunePrebuildDirectories(path.join(bcryptDir, 'prebuilds'), selected);
}

function runtimeArtifact(version, platform, arch) {
  if (platform === 'linux') return `node-v${version}-linux-${arch}.tar.xz`;
  if (platform === 'darwin') return `node-v${version}-darwin-${arch}.tar.gz`;
  if (platform === 'win32') return `node-v${version}-win-${arch}.zip`;
  throw new Error(`Unsupported platform: ${platform}`);
}

async function download(url, destination, fetchImpl = fetch) {
  const response = await fetchImpl(url);
  if (!response.ok) throw new Error(`download failed (${response.status}): ${url}`);
  const buffer = Buffer.from(await response.arrayBuffer());
  fs.writeFileSync(destination, buffer);
  return buffer;
}

async function fetchExpectedSha(version, artifact, fetchImpl = fetch) {
  const response = await fetchImpl(`https://nodejs.org/dist/v${version}/SHASUMS256.txt`);
  if (!response.ok) throw new Error(`cannot fetch SHASUMS256.txt (${response.status})`);
  const text = await response.text();
  for (const line of text.split('\n')) {
    const [sha, name] = line.trim().split(/\s+/);
    if (name === artifact) return sha;
  }
  throw new Error(`no checksum for ${artifact}`);
}

function extractRuntime(archive, workDir) {
  // Windows 10+ and every CI runner ship bsdtar, which also reads .zip.
  execFileSync('tar', ['-xf', archive, '-C', workDir], { stdio: 'inherit' });
  return fs.readdirSync(workDir).find((name) => name.startsWith('node-v'));
}

async function verifyRuntimeArchive(version, artifact, archive, fetchImpl) {
  const buffer = await download(`https://nodejs.org/dist/v${version}/${artifact}`, archive, fetchImpl);
  const expected = await fetchExpectedSha(version, artifact, fetchImpl);
  const actual = createHash('sha256').update(buffer).digest('hex');
  if (actual !== expected) {
    throw new Error(`checksum mismatch for ${artifact}: expected ${expected}, got ${actual}`);
  }
}

function runtimeBinaryPaths(outDir, workDir, extractedRoot, platform) {
  const binaryName = platform === 'win32' ? 'node.exe' : 'node';
  const binarySource = platform === 'win32'
    ? path.join(workDir, extractedRoot, 'node.exe')
    : path.join(workDir, extractedRoot, 'bin', 'node');
  return { binary: path.join(outDir, 'runtime', binaryName), binarySource };
}

function copyRuntimeBinary(binarySource, binary, platform) {
  fs.copyFileSync(binarySource, binary);
  if (platform !== 'win32') fs.chmodSync(binary, 0o755);
}

function installRuntime(outDir, version, platform, arch, extractedRoot, workDir, log) {
  if (!extractedRoot) throw new Error(`could not find extracted Node in ${workDir}`);
  const runtimeDir = path.join(outDir, 'runtime');
  fs.mkdirSync(runtimeDir, { recursive: true });
  const { binary, binarySource } = runtimeBinaryPaths(outDir, workDir, extractedRoot, platform);
  copyRuntimeBinary(binarySource, binary, platform);
  copyRuntimeLicense(workDir, extractedRoot, runtimeDir);
  log(`[stage] runtime ${version} (${platform}-${arch}) staged`);
  return binary;
}

function copyRuntimeLicense(workDir, extractedRoot, runtimeDir) {
  const license = path.join(workDir, extractedRoot, 'LICENSE');
  if (fs.existsSync(license)) fs.copyFileSync(license, path.join(runtimeDir, 'LICENSE'));
}

function runtimeDependencies(overrides) {
  return Object.assign({
    platform: process.platform,
    arch: process.arch,
    tempDir: os.tmpdir(),
    fetchImpl: fetch,
    extractImpl: extractRuntime,
    log: console.log,
    removeTemp: rmrf,
  }, overrides);
}

async function prepareRuntimeArchive(outDir, version, artifact, workDir, dependencies) {
  const archive = path.join(workDir, artifact);
  dependencies.log(`[stage] downloading ${artifact}`);
  await verifyRuntimeArchive(version, artifact, archive, dependencies.fetchImpl);
  return dependencies.extractImpl(archive, workDir);
}

async function stageRuntime(outDir, version, injected = {}) {
  const dependencies = runtimeDependencies(injected);
  const artifact = runtimeArtifact(version, dependencies.platform, dependencies.arch);
  const workDir = fs.mkdtempSync(path.join(dependencies.tempDir, 'minierp-runtime-'));
  try {
    const extractedRoot = await prepareRuntimeArchive(outDir, version, artifact, workDir, dependencies);
    return installRuntime(
      outDir, version, dependencies.platform, dependencies.arch,
      extractedRoot, workDir, dependencies.log,
    );
  } finally {
    dependencies.removeTemp(workDir);
  }
}

function smokeNativeModules(outDir) {
  const binary = path.join(outDir, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node');
  const sqlite = path.join(outDir, 'node_modules', 'better-sqlite3');
  const bcrypt = path.join(outDir, 'node_modules', 'bcrypt');
  const script = `
    const Database = require(process.argv[1]);
    const db = new Database(':memory:');
    db.exec('CREATE TABLE t(x)');
    db.close();
    require(process.argv[2]);
    console.log('ABI OK node=' + process.version + ' modules=' + process.versions.modules);
  `;
  console.log('[stage] verifying bundled runtime + native modules');
  execFileSync(binary, ['-e', script, sqlite, bcrypt], { stdio: 'inherit' });
}

function directorySize(dir) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    total += entry.isDirectory() ? directorySize(full) : fs.statSync(full).size;
  }
  return total;
}

function stagingSteps() {
  return {
    removeOutput: rmrf,
    createOutput: (outDir) => fs.mkdirSync(outDir, { recursive: true }),
    copyDist,
    copyPackageFiles,
    installProductionDeps,
    pruneBcryptPrebuilds,
    stageRuntime,
    smokeNativeModules,
    directorySize,
    log: console.log,
  };
}

function prepareOutput(outDir, steps) {
  steps.removeOutput(outDir);
  steps.createOutput(outDir);
}

function copyPayloadInputs(args, outDir, steps) {
  steps.copyDist(path.resolve(args.dist), outDir);
  steps.copyPackageFiles(outDir);
}

async function stageOptionalDependencies(args, outDir, steps) {
  if (args.skipNpm) return;
  steps.installProductionDeps(outDir);
  steps.pruneBcryptPrebuilds(outDir);
}

async function stageOptionalRuntime(args, outDir, steps) {
  if (args.skipRuntime) return;
  await steps.stageRuntime(outDir, args.nodeVersion);
  steps.smokeNativeModules(outDir);
}

function reportPayload(outDir, args, steps) {
  const sizeMb = (steps.directorySize(outDir) / 1024 / 1024).toFixed(1);
  steps.log(`[stage] ready: ${outDir} (${sizeMb} MB, node ${args.nodeVersion})`);
}

async function stagePayload(args, overrides = {}) {
  const steps = Object.assign(stagingSteps(), overrides);
  const outDir = args.out;
  prepareOutput(outDir, steps);
  copyPayloadInputs(args, outDir, steps);
  await stageOptionalDependencies(args, outDir, steps);
  await stageOptionalRuntime(args, outDir, steps);
  reportPayload(outDir, args, steps);
  return outDir;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  await stagePayload(args);
}

export { parseArgs, shouldCopyDistEntry, stagePayload, stageRuntime };

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`[stage] failed: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  });
}
