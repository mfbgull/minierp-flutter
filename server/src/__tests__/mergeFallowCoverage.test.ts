import { afterAll, describe, expect, it } from '@jest/globals';
import { spawnSync } from 'child_process';
import { createRequire } from 'module';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { z } from 'zod';
import { mappedScriptSource, mergeFallowCoverage } from '../../scripts/lib/merge-fallow-coverage.cjs';

const root = path.resolve(__dirname, '../../..');
const requireFromTest = createRequire(__filename);
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'minierp-coverage-merge-'));
afterAll(() => fs.rmSync(temporary, { recursive: true, force: true }));

const coverageSchema = z.record(z.string(), z.object({
  fnMap: z.record(z.string(), z.object({ name: z.string() })),
  f: z.record(z.string(), z.number()),
  s: z.record(z.string(), z.number()),
}));

describe('mappedScriptSource', () => {
  it('returns unchanged fresh JavaScript without a cached map', () => {
    const filename = path.join(temporary, 'fresh-script.js');
    const source = 'console.log("fresh");\n';
    fs.writeFileSync(filename, source);

    expect(mappedScriptSource(filename, undefined, Date.now() + 1000)).toEqual({ source });
  });

  it('rejects TypeScript without a cached map', () => {
    const filename = path.join(temporary, 'unmapped-script.ts');
    fs.writeFileSync(filename, 'const value: number = 1;\n');

    expect(mappedScriptSource(filename, undefined, Date.now() + 1000)).toBeUndefined();
  });

  it('rejects JavaScript changed after the V8 capture', () => {
    const filename = path.join(temporary, 'stale-script.js');
    fs.writeFileSync(filename, 'console.log("stale");\n');

    expect(mappedScriptSource(filename, undefined, Date.now() - 1000)).toBeUndefined();
  });

  it('rejects a cached map when its original source differs', () => {
    const filename = path.join(temporary, 'changed-script.ts');
    const source = 'const value: number = 2;\n';
    fs.writeFileSync(filename, source);

    expect(mappedScriptSource(filename, {
      data: { sourcesContent: ['const value: number = 1;\n'] },
      lineLengths: [],
    }, Date.now())).toBeUndefined();
  });

  it('maps TypeScript when the cached source and generated line offsets match', () => {
    const filename = path.join(temporary, 'mapped-script.ts');
    const source = 'const value: number = 1;\nconsole.log(value);\n';
    fs.writeFileSync(filename, source);
    const compiler = requireFromTest('ts-node').create({
      project: path.join(root, 'server/tsconfig.test.json'),
      transpileOnly: true,
    });
    const generated = compiler.compile(source, filename);
    const lineLengths = generated.split('\n').map((line: string) => line.length);
    const cachedMap = {
      data: { version: 3, sources: [filename], sourcesContent: [source], names: [], mappings: '' },
      lineLengths,
    };

    expect(mappedScriptSource(filename, cachedMap, Date.now())).toEqual({
      source: generated,
      sourceMap: { sourcemap: cachedMap.data },
    });
  });

  it('throws when transpilation no longer matches captured line offsets', () => {
    const filename = path.join(temporary, 'offset-mismatch.ts');
    const source = 'const value: number = 1;\nconsole.log(value);\n';
    fs.writeFileSync(filename, source);
    const compiler = requireFromTest('ts-node').create({
      project: path.join(root, 'server/tsconfig.test.json'),
      transpileOnly: true,
    });
    const generated = compiler.compile(source, filename);
    const lineLengths = generated.split('\n').map((line: string) => line.length);
    lineLengths[0] += 1;

    expect(() => mappedScriptSource(filename, {
      data: { version: 3, sources: [filename], sourcesContent: [source], names: [], mappings: '' },
      lineLengths,
    }, Date.now())).toThrow(`Compiled coverage offsets do not match ${filename}`);
  });
});

describe('CLI coverage integration', () => {
  it('merges actual CLI execution and retains existing Istanbul hits', async () => {
    const raw = path.join(temporary, 'v8');
    const base = path.join(temporary, 'istanbul.json');
    const output = path.join(temporary, 'merged.json');
    const existing = path.join(temporary, 'already-covered.js');
    fs.writeFileSync(base, JSON.stringify({
      [existing]: {
        path: existing,
        statementMap: { 0: { start: { line: 1, column: 0 }, end: { line: 1, column: 1 } } },
        s: { 0: 7 }, fnMap: {}, f: {}, branchMap: {}, b: {},
      },
    }));
    const cli = path.join(root, 'scripts/openspec-archive-guard.js');
    const child = spawnSync(process.execPath, [cli], {
      cwd: root,
      env: { ...process.env, NODE_V8_COVERAGE: raw },
      encoding: 'utf8',
      timeout: 10000,
    });
    expect(child.error).toBeUndefined();
    expect(child.status).toBe(2);
    const summary = await mergeFallowCoverage(base, [raw], output);
    expect(summary.converted).toContain(cli);
    const merged = coverageSchema.parse(JSON.parse(fs.readFileSync(output, 'utf8')));
    expect(merged[existing].s['0']).toBe(7);
    const main = Object.entries(merged[cli].fnMap).find(([, fn]) => fn.name === 'main');
    expect(main).toBeDefined();
    if (!main) throw new Error('CLI main missing from converted coverage');
    expect(merged[cli].f[main[0]]).toBeGreaterThan(0);

    const repeatedOutput = path.join(temporary, 'retained-mappings.json');
    await mergeFallowCoverage(output, [raw], repeatedOutput);
    const repeated = coverageSchema.parse(JSON.parse(fs.readFileSync(repeatedOutput, 'utf8')));
    expect(repeated).toEqual(merged);

    for (const filename of fs.readdirSync(raw)) {
      fs.utimesSync(path.join(raw, filename), new Date(0), new Date(0));
    }
    const staleOutput = path.join(temporary, 'stale.json');
    const stale = await mergeFallowCoverage(base, [raw], staleOutput);
    expect(stale.stale).toContain(cli);
    const retained = coverageSchema.parse(JSON.parse(fs.readFileSync(staleOutput, 'utf8')));
    expect(Object.keys(retained)).toEqual([existing]);
    expect(retained[existing].s['0']).toBe(7);
  });
});
