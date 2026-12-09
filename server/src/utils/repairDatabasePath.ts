import fs from 'fs';
import path from 'path';

class DuplicatePurchaseRepairError extends Error {}

export function resolveRepairDatabase(
  directory: string | undefined,
  canonicalDirectory: string,
): string {
  if (!directory?.trim()) {
    throw new DuplicatePurchaseRepairError('Set DATABASE_PATH to an isolated current-schema database directory.');
  }
  const candidate = path.resolve(directory, 'erp.db');
  const canonical = path.resolve(canonicalDirectory, 'erp.db');
  if (candidate === canonical) {
    throw new DuplicatePurchaseRepairError('Refusing the canonical live database; use an isolated copy.');
  }
  const candidateInfo = fs.statSync(candidate);
  const canonicalInfo = fs.statSync(canonical, { throwIfNoEntry: false });
  if (canonicalInfo && (fs.realpathSync(candidate) === fs.realpathSync(canonical)
    || (candidateInfo.dev === canonicalInfo.dev && candidateInfo.ino === canonicalInfo.ino))) {
    throw new DuplicatePurchaseRepairError('Refusing an alias of the canonical live database; use an isolated copy.');
  }
  return candidate;
}
