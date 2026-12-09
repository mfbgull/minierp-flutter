import Database from 'better-sqlite3';
import path from 'path';
import { defaultDbDir } from '../utils/serverRoot';
import { resolveRepairDatabase } from '../utils/repairDatabasePath';

const PURCHASE_NO = 'PURCH-2026-0004';

interface RepairPurchase {
  readonly id: number;
  readonly warehouse_id: number;
  readonly quantity: number;
  readonly total_cost: number;
  readonly voided_at: string | null;
}

async function main(): Promise<void> {
  const dbPath = resolveRepairDatabase(process.env.DATABASE_PATH, defaultDbDir());
  const preview = new Database(dbPath, { readonly: true, fileMustExist: true });
  let purchase: RepairPurchase | undefined;
  try {
    purchase = preview.prepare<unknown[], RepairPurchase>(
      'SELECT id, warehouse_id, quantity, total_cost, voided_at FROM purchases WHERE purchase_no = ?'
    ).get(PURCHASE_NO);
  } finally {
    preview.close();
  }
  if (!purchase || purchase.voided_at) {
    console.log(`${PURCHASE_NO}: nothing to fix (missing or already voided).`);
    return;
  }
  console.log(`${PURCHASE_NO}: ${purchase.quantity} units in warehouse ${purchase.warehouse_id}, amount ${purchase.total_cost}.`);
  if (!process.argv.includes('--apply')) {
    console.log('Read-only preview. Re-run with --apply to use the protected purchase void operation.');
    return;
  }

  process.env.DATABASE_PATH = path.dirname(dbPath);
  const { default: db } = await import('../config/database');
  try {
    const backupPath = `${dbPath}.backup-${Date.now()}-${process.pid}`;
    await db.backup(backupPath);
    console.log(`Backup written to: ${backupPath}`);
    const { default: PurchaseModel } = await import('../models/Purchase');
    PurchaseModel.void(purchase.id, 1, `Duplicate purchase correction: ${PURCHASE_NO}`, db);
    console.log(`${PURCHASE_NO}: voided with stock, supplier ledger and GL reversal; original record retained.`);
  } finally {
    db.close();
  }
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Duplicate purchase repair failed.');
  process.exitCode = 1;
});
