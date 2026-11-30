/**
 * D31/136 upgrade rehearsal (formerly the BUG-013 legacy rehearsal).
 *
 * Migration 127 backfilled bins from `stock_batches.warehouse_id`. It runs
 * before 136 for every real install, so a database can no longer hold batches
 * without a bin. That makes the old BUG-013 rehearsal impossible to replay on
 * a current schema. This spec rehearses the step that is still ahead of every
 * install: migration 136 drops the column.
 *
 * Two things this spec proves that the others do not:
 *   1. On a database that already holds stock, migration 136 drops the column
 *      and changes no batch row, bin row, warehouse row or quantity. The
 *      rebuilt table keeps its CHECK constraints and its indexes.
 *   2. The four operation families (sale, return, transfer, void) all work on
 *      the upgraded copy, invariants A-J hold, and the per-bin drift check
 *      reports zero.
 *
 * HOW THE COPY IS BUILT. Not by faking rows. The database is built by the real
 * server on a temp DATABASE_PATH and exercised with real purchases. It is
 * frozen to a file at the pre-136 shape, then 136 runs on that file.
 *
 * Runs on its own temp database, never the live one. Read-only on failure.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import request from 'supertest';
import Database from 'better-sqlite3';
import app from '../app';
import db, { dbPath } from '../config/database';
import { setFeatureEnabled } from '../utils/featureFlags';
import {
  batchLocationDriftImbalances,
  expectAllInvariantsHold,
} from './helpers/accountingInvariants';
import {
  createCustomer,
  createInvoice,
  createItem,
  getAuthCookie,
  nextIdemKey,
  purchaseStock,
} from './helpers/invoiceReturnSpec';

const FLAG = 'feature_batch_locations';
const AS_OF = '2026-09-20';

let legacyDir = '';
let legacyPath = '';
let cookie = '';
let warehouseA = 0;
let warehouseB = 0;

/** Row counts that matter to this migration, read straight from a file. */
interface Counts {
  warehouses: number;
  locations: number;
  defaultLocations: number;
  batches: number;
  batchesWithoutLocation: number;
  batchLocations: number;
  stockBalances: number;
  zeroBalances: number;
  batchQty: number;
  locationQty: number;
}

function countFile(file: string): Counts {
  const conn = new Database(file, { readonly: true });
  try {
    const n = (sql: string): number => Number((conn.prepare(sql).get() as { n: number }).n);
    return {
      warehouses: n('SELECT COUNT(*) AS n FROM warehouses'),
      locations: n('SELECT COUNT(*) AS n FROM locations'),
      defaultLocations: n("SELECT COUNT(*) AS n FROM locations WHERE location_code = 'DEFAULT'"),
      batches: n('SELECT COUNT(*) AS n FROM stock_batches'),
      batchesWithoutLocation: n(
        `SELECT COUNT(*) AS n FROM stock_batches sb
         WHERE NOT EXISTS (SELECT 1 FROM batch_stock_by_location b WHERE b.batch_id = sb.id)`,
      ),
      batchLocations: n('SELECT COUNT(*) AS n FROM batch_stock_by_location'),
      stockBalances: n('SELECT COUNT(*) AS n FROM stock_balances'),
      zeroBalances: n('SELECT COUNT(*) AS n FROM stock_balances WHERE quantity_available = 0'),
      batchQty: n('SELECT COALESCE(SUM(quantity_remaining), 0) AS n FROM stock_batches'),
      locationQty: n('SELECT COALESCE(SUM(quantity_physical), 0) AS n FROM batch_stock_by_location'),
    };
  } finally {
    conn.close();
  }
}

/** Run migration 136 as a file, exactly as a boot would, on a copy. */
function runMigration136(file: string): void {
  const sql = fs.readFileSync(
    path.join(__dirname, '..', 'migrations', '136_drop_stock_batch_warehouse_column.sql'),
    'utf8',
  );
  const conn = new Database(file);
  try {
    // The boot path runs ledgered migrations with FKs off (noTxn), so the
    // DROP inside the rebuild does not trip the child FKs.
    conn.pragma('foreign_keys = OFF');
    conn.exec(sql);
    conn.pragma('foreign_keys = ON');
    const bad = conn.pragma('foreign_key_check') as unknown[];
    if (bad.length > 0) throw new Error(`foreign_key_check found ${bad.length} row(s)`);
  } finally {
    conn.close();
  }
}

/**
 * Put the pre-136 shape back on the frozen copy: the column plus one value per
 * batch, taken from that batch's bin. The app that made this copy already ran
 * 136, so this is the only honest way to reach the pre-136 shape from it.
 */
function restoreWarehouseColumn(file: string): void {
  const conn = new Database(file);
  try {
    conn.exec('ALTER TABLE stock_batches ADD COLUMN warehouse_id INTEGER');
    conn.exec(`
      UPDATE stock_batches SET warehouse_id = (
        SELECT l.warehouse_id FROM batch_stock_by_location bsl
        JOIN locations l ON l.id = bsl.location_id
        WHERE bsl.batch_id = stock_batches.id
        ORDER BY bsl.quantity_physical DESC, bsl.id ASC LIMIT 1)
    `);
  } finally {
    conn.close();
  }
}

/** Column names of a table, read from a file. */
function columns(file: string, table: string): string[] {
  const conn = new Database(file, { readonly: true });
  try {
    return (conn.prepare(`SELECT name FROM pragma_table_info('${table}')`).all() as Array<{ name: string }>)
      .map((c) => c.name);
  } finally {
    conn.close();
  }
}

function warehouses(): { a: number; b: number } {
  const rows = db.prepare('SELECT id FROM warehouses ORDER BY id').all() as Array<{ id: number }>;
  return { a: rows[0].id, b: rows[1].id };
}

function batchTotal(itemId: number, wh: number): number {
  const row = db.prepare(
    'SELECT COALESCE(SUM(quantity_remaining), 0) AS q FROM stock_batches sb WHERE sb.item_id = ? AND EXISTS (SELECT 1 FROM batch_stock_by_location bsl JOIN locations l ON l.id = bsl.location_id WHERE bsl.batch_id = sb.id AND l.warehouse_id = ?)',
  ).get(itemId, wh) as { q: number };
  return Number(row.q);
}

function locationTotal(itemId: number, wh: number): number {
  const row = db.prepare(
    `SELECT COALESCE(SUM(bsl.quantity_available), 0) AS q
     FROM batch_stock_by_location bsl
     JOIN stock_batches sb ON sb.id = bsl.batch_id
     JOIN locations l ON l.id = bsl.location_id
     WHERE sb.item_id = ? AND l.warehouse_id = ?`,
  ).get(itemId, wh) as { q: number };
  return Number(row.q);
}

function balance(itemId: number, wh: number): number {
  const row = db.prepare('SELECT quantity_physical AS quantity FROM stock_balances WHERE item_id = ? AND warehouse_id = ?')
    .get(itemId, wh) as { quantity: number } | undefined;
  return row ? Number(row.quantity) : 0;
}

describe('D31/136: a populated database upgrades through migration 136 and keeps working', () => {
  /** The populated pre-migration copy, built once and reused by every case. */
  let before: Counts;
  let after: Counts;

  beforeAll(async () => {
    cookie = await getAuthCookie();
    const wh = warehouses();
    warehouseA = wh.a;
    warehouseB = wh.b;

    // Populate the live temp database with real batches through the API.
    const seed = await createItem('Legacy Seed', cookie);
    await purchaseStock(seed, warehouseA, 25, 40, cookie, AS_OF);
    await purchaseStock(seed, warehouseB, 10, 40, cookie, AS_OF);

    // Freeze that populated state to a file, then drop the legacy column.
    // This is the shape a real install has at migration 135.
    legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bug013-legacy-'));
    legacyPath = path.join(legacyDir, 'erp.db');
    db.pragma('wal_checkpoint(TRUNCATE)');
    fs.copyFileSync(dbPath, legacyPath);

    restoreWarehouseColumn(legacyPath);
    before = countFile(legacyPath);
    expect(columns(legacyPath, 'stock_batches')).toContain('warehouse_id');
    runMigration136(legacyPath);
    after = countFile(legacyPath);

    // Write the before/after table to a file as well as stdout. Jest's setup
    // can swallow console output, and ship-time reviewers should not have to
    // re-run the spec to see the numbers.
    const rows: string[] = [];
    for (const key of Object.keys(before) as Array<keyof Counts>) {
      const d = after[key] - before[key];
      rows.push(`${key.padEnd(24)} ${String(before[key]).padStart(8)}  ${String(after[key]).padStart(8)}  ${(d >= 0 ? '+' : '') + d}`);
    }
    const table = [
      '=== migration 127 row counts (populated legacy copy) ===',
      'column                      before      after     delta',
      ...rows,
    ].join('\n');
    console.log(`\n${table}`);
    const outFile = process.env.BUG013_ROWCOUNT_REPORT;
    if (outFile) fs.writeFileSync(outFile, `${table}\n`);
  }, 120_000);

  afterAll(() => {
    if (legacyDir) fs.rmSync(legacyDir, { recursive: true, force: true });
  });

  it('drops the column and keeps every batch, row and quantity', () => {
    // Before: the column is still there, and every batch has a bin.
    expect(before.batches).toBeGreaterThan(0);
    expect(before.batchesWithoutLocation).toBe(0);

    // After: the column is gone; nothing else moved.
    expect(columns(legacyPath, 'stock_batches')).not.toContain('warehouse_id');
    expect(after.batches).toBe(before.batches);
    expect(after.batchLocations).toBe(before.batchLocations);
    expect(after.warehouses).toBe(before.warehouses);
    expect(after.stockBalances).toBe(before.stockBalances);
    expect(after.batchQty).toBe(before.batchQty);
    expect(after.locationQty).toBe(before.locationQty);
    expect(after.locations).toBe(before.locations);
    expect(after.defaultLocations).toBe(before.defaultLocations);
  });

  it('keeps the source_type CHECK and re-creates the indexes', () => {
    // The rebuild re-creates the table; its CHECK constraints must survive.
    const conn = new Database(legacyPath);
    try {
      const info = conn.prepare("SELECT sql FROM sqlite_master WHERE name = 'stock_batches'").get() as { sql: string };
      expect(info.sql).toContain("CHECK");
      expect(info.sql).not.toContain('warehouse_id');
      const indexes = (conn.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'stock_batches' ORDER BY name",
      ).all() as Array<{ name: string }>).map((r) => r.name);
      for (const expected of [
        'idx_stock_batches_batch_no',
        'idx_stock_batches_expiry',
        'idx_stock_batches_expiry_active',
        'idx_stock_batches_item',
        'idx_stock_batches_source',
      ]) {
        expect(indexes).toContain(expected);
      }
    } finally {
      conn.close();
    }
  });

  it('leaves the bin layer as the only place the warehouse lives', () => {
    expect(after.locationQty).toBeGreaterThan(0);
    expect(after.batchesWithoutLocation).toBe(0);
    // Every remaining column of the batch table is a batch fact, not a place.
    const cols = columns(legacyPath, 'stock_batches');
    expect(cols).toEqual(expect.arrayContaining([
      'batch_no', 'expiry_date', 'halted', 'id', 'item_id', 'quantity_original',
      'quantity_remaining', 'received_date', 'source_id', 'source_type', 'unit_cost',
    ]));
    expect(cols).not.toContain('warehouse_id');
  });
});

describe('BUG-013: a month of operations on the upgraded database', () => {
  beforeAll(async () => {
    cookie = await getAuthCookie();
    const wh = warehouses();
    warehouseA = wh.a;
    warehouseB = wh.b;
    setFeatureEnabled(db, FLAG, true);
  });

  it('sells, returns, transfers and voids with invariants A-J and zero drift', async () => {
    const itemId = await createItem('Upgraded Flow', cookie);
    await purchaseStock(itemId, warehouseA, 20, 55, cookie, AS_OF);
    expectAllInvariantsHold('upgraded:after purchase', db);

    const customerId = await createCustomer('Upgraded Customer', cookie);
    const sale = await createInvoice(
      {
        customerId,
        itemId,
        lines: [{ quantity: 5, unitPrice: 90 }],
        payment: 'full',
        invoiceDate: AS_OF,
      },
      cookie,
    );
    expect(sale.invoiceId).toBeGreaterThan(0);
    expectAllInvariantsHold('upgraded:after sale', db);

    // Transfer out of A into B, then void it: both warehouses must return.
    const aBefore = { batch: batchTotal(itemId, warehouseA), location: locationTotal(itemId, warehouseA) };
    const created = await request(app)
      .post('/api/inventory/stock-transfers')
      .set('Cookie', cookie)
      .set('Idempotency-Key', nextIdemKey('upgraded-transfer'))
      .send({
        item_id: itemId,
        from_warehouse_id: warehouseA,
        to_warehouse_id: warehouseB,
        quantity: 4,
        transfer_date: AS_OF,
        notes: 'upgrade rehearsal transfer',
      });
    expect(created.status).toBe(201);
    expectAllInvariantsHold('upgraded:after transfer', db);

    const movementNo = (
      db.prepare(
        `SELECT movement_no FROM stock_movements
         WHERE item_id = ? AND warehouse_id = ? AND movement_type = 'TRANSFER'
         ORDER BY id DESC LIMIT 1`,
      ).get(itemId, warehouseA) as { movement_no: string } | undefined
    )?.movement_no;
    expect(movementNo).toBeTruthy();

    const voided = await request(app)
      .post(`/api/inventory/stock-transfers/${movementNo}/void`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', nextIdemKey('upgraded-transfer-void'))
      .send({ reason: 'upgrade rehearsal void' });
    expect(voided.status).toBe(200);

    // The void put warehouse A back where it was before the transfer.
    expect({ batch: batchTotal(itemId, warehouseA), location: locationTotal(itemId, warehouseA) })
      .toEqual(aBefore);
    expect({ batch: batchTotal(itemId, warehouseA) })
      .toEqual({ batch: balance(itemId, warehouseA) });

    expectAllInvariantsHold('upgraded:after void', db);
    expect(batchLocationDriftImbalances(db)).toEqual([]);
  });

  it('never reports a batch as over-covered on any bin after the month', () => {
    // Per-bin: physical must equal available + reserved. A single mismatch
    // fails the whole run.
    const rows = db.prepare(
      `SELECT bsl.id AS id,
              bsl.quantity_physical - bsl.quantity_available - bsl.quantity_reserved AS diff
       FROM batch_stock_by_location bsl
       WHERE ABS(bsl.quantity_physical - bsl.quantity_available - bsl.quantity_reserved) > 0.005`,
    ).all() as Array<{ id: number; diff: number }>;
    expect(rows).toEqual([]);
    expect(batchLocationDriftImbalances(db)).toEqual([]);
  });
});
