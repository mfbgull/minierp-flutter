import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

const canonicalDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'repair-path-canonical-'));
jest.mock('../utils/serverRoot', () => ({
  defaultDbDir: () => canonicalDirectory,
}));

import { resolveRepairDatabase } from '../utils/repairDatabasePath';

let directory: string;
let previousDatabasePath: string | undefined;

beforeEach(() => {
  previousDatabasePath = process.env.DATABASE_PATH;
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'repair-path-isolated-'));
  delete process.env.DATABASE_PATH;
});

afterEach(() => {
  if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
  else process.env.DATABASE_PATH = previousDatabasePath;
  fs.rmSync(directory, { recursive: true, force: true });
});

afterAll(() => {
  fs.rmSync(canonicalDirectory, { recursive: true, force: true });
});

describe('resolveRepairDatabase', () => {
  it('requires an isolated database directory', () => {
    expect(() => resolveRepairDatabase(process.env.DATABASE_PATH, canonicalDirectory)).toThrow(
      'Set DATABASE_PATH to an isolated current-schema database directory.'
    );
  });

  it('rejects the canonical database path before opening it', () => {
    process.env.DATABASE_PATH = canonicalDirectory;

    expect(() => resolveRepairDatabase(process.env.DATABASE_PATH, canonicalDirectory)).toThrow(
      'Refusing the canonical live database; use an isolated copy.'
    );
  });

  it('rejects a symlink alias of the canonical database', () => {
    const canonicalPath = path.join(canonicalDirectory, 'erp.db');
    const aliasDirectory = path.join(directory, 'alias');
    fs.mkdirSync(aliasDirectory);
    fs.writeFileSync(canonicalPath, 'fixture only');
    fs.symlinkSync(canonicalPath, path.join(aliasDirectory, 'erp.db'));
    process.env.DATABASE_PATH = aliasDirectory;

    expect(() => resolveRepairDatabase(process.env.DATABASE_PATH, canonicalDirectory)).toThrow(
      'Refusing an alias of the canonical live database; use an isolated copy.'
    );
  });

  it('returns the database path for an isolated copy', () => {
    fs.writeFileSync(path.join(directory, 'erp.db'), 'fixture only');
    process.env.DATABASE_PATH = directory;

    expect(resolveRepairDatabase(process.env.DATABASE_PATH, canonicalDirectory)).toBe(path.join(directory, 'erp.db'));
  });
});
