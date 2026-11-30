/**
 * BUG-013 / D31: a batch always has a bin, in both flag states.
 *
 * The old defect: `sellableAvailabilityByWarehouseSql` read
 * `batch_stock_by_location` when `feature_batch_locations` was on, but the
 * flag also gated the WRITE, so batches created while it was off had no bin.
 * Flipping the flag on made every sale see sellable stock 0.
 *
 * The repair is now permanent, not a one-off migration: every add path writes
 * a DEFAULT bin regardless of the flag, and migration 136 removed the
 * warehouse column a batch used to carry, so the bin table is the ONLY place a
 * batch's warehouse is recorded. 127_backfill_batch_stock_by_location.sql is
 * frozen by checksum and runs once, before 136; it can never be replayed, so
 * these tests drive the live write paths instead of replaying it.
 */
import { beforeAll, describe, expect, it } from '@jest/globals';
import request from 'supertest';
import app from '../app';
import db from '../config/database';
import { createCustomer, createItem, getAuthCookie, nextIdemKey, purchaseStock } from './helpers/invoiceReturnSpec';
import { batchLocationDriftImbalances, expectAllInvariantsHold } from './helpers/accountingInvariants';
import { setFeatureEnabled } from '../utils/featureFlags';

function locationRowsFor(batchId: number): number {
  return (db.prepare(
    'SELECT COUNT(*) AS n FROM batch_stock_by_location WHERE batch_id = ?',
  ).get(batchId) as { n: number }).n;
}

function batchFor(itemId: number): { id: number; quantity_remaining: number } {
  return db.prepare(
    'SELECT id, quantity_remaining FROM stock_batches WHERE item_id = ? ORDER BY id DESC LIMIT 1',
  ).get(itemId) as { id: number; quantity_remaining: number };
}

function warehouseId(): number {
  return (db.prepare('SELECT id FROM warehouses WHERE is_active = 1 LIMIT 1').get() as { id: number }).id;
}

function sellableFromLocationTable(itemId: number): number {
  return (db.prepare(`
    SELECT COALESCE(SUM(bsl.quantity_available), 0) AS q
    FROM batch_stock_by_location bsl
    JOIN stock_batches sb ON sb.id = bsl.batch_id
    WHERE sb.item_id = ?
  `).get(itemId) as { q: number }).q;
}

describe('BUG-013: legacy batches survive a feature_batch_locations flip', () => {
  let cookie: string;
  let customerId: number;

  beforeAll(async () => {
    cookie = await getAuthCookie();
    customerId = await createCustomer('Flip Flag Co', cookie);
  });

  it('a batch bought with the flag off gets a location row and stays sellable after the flip', async () => {
    // Guarantee the legacy shape regardless of what earlier tests left behind.
    setFeatureEnabled(db, 'feature_batch_locations', false);

    const itemId = await createItem('Legacy Flip Item', cookie);
    const wh = warehouseId();
    await purchaseStock(itemId, wh, 7, 40, cookie);

    const batch = batchFor(itemId);
    expect(Number(batch.quantity_remaining)).toBeCloseTo(7, 3);

    // The write path is not gated on the flag, so a new batch gets its
    // location row even while the flag is off. The flag only chooses which
    // source is READ.
    expect(locationRowsFor(batch.id)).toBe(1);

    // Flip the flag on. Before the fix this is where sales broke.
    setFeatureEnabled(db, 'feature_batch_locations', true);

    // The row carries the real quantity, so the two sources agree.
    expect(sellableFromLocationTable(itemId)).toBeCloseTo(Number(batch.quantity_remaining), 3);
    expect(batchLocationDriftImbalances(db)).toEqual([]);
    setFeatureEnabled(db, 'feature_batch_locations', false);
  });

  it('still sells after the flip, for the right quantity', async () => {
    setFeatureEnabled(db, 'feature_batch_locations', true);

    const itemId = await createItem('Legacy Flip Sale Item', cookie);
    const wh = warehouseId();
    await purchaseStock(itemId, wh, 10, 25, cookie);

    const before = sellableFromLocationTable(itemId);
    expect(before).toBeGreaterThanOrEqual(10);

    const res = await request(app)
      .post('/api/invoices')
      .set('Cookie', cookie)
      .set('Idempotency-Key', nextIdemKey('bug013-sale'))
      .send({
        customer_id: customerId,
        invoice_date: '2026-11-05',
        warehouse_id: wh,
        items: [{ item_id: itemId, quantity: 4, unit_price: 100 }],
      });
    // Before the fix this returned 400 with "sellable stock 0, requested 4".
    expect(res.status).toBe(201);

    // Deduct the real quantity from BOTH sources, and keep them in step.
    const after = batchFor(itemId);
    expect(sellableFromLocationTable(itemId)).toBeCloseTo(Number(after.quantity_remaining), 3);
    expect(batchLocationDriftImbalances(db)).toEqual([]);
    expectAllInvariantsHold('sold after a legacy flag flip');

    // Restore the shipped default so this spec cannot leak the flag on.
    setFeatureEnabled(db, 'feature_batch_locations', false);
  });

  it('no batch without a bin: the backfill invariant is now a write-time rule', () => {
    // What 127 backfilled once is now guaranteed on every insert. A batch with
    // no bin would be invisible to the location read and would make
    // recordExpiryTransfer / writeOffBatch throw "no stock in any location".
    const orphans = db.prepare(`
      SELECT COUNT(*) AS n FROM stock_batches sb
      WHERE NOT EXISTS (SELECT 1 FROM batch_stock_by_location bsl WHERE bsl.batch_id = sb.id)
    `).get() as { n: number };
    expect(orphans.n).toBe(0);

    // D31: and the warehouse column that 127 needed is gone for good.
    const columns = (db.prepare("SELECT name FROM pragma_table_info('stock_batches')").all() as Array<{ name: string }>)
      .map((c) => c.name);
    expect(columns).not.toContain('warehouse_id');
  });
});
