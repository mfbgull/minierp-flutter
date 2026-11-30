/**
 * Reversal-rules Phase 5 — accounting-invariant regression suite.
 *
 * Invariant A (GL balance): every reference group in journal_lines sums
 *   debit == credit; the ledger as a whole is balanced.
 * Invariant B (GL ↔ customer subledger): each invoice's posted GL cash
 *   collected (SUM of Dr cash over its PAYMENT entries) equals the net
 *   non-voided allocations on that invoice.
 * Invariant C (subledger ↔ source): customers.current_balance equals the
 *   ledger sum; invoices.paid_amount equals the non-voided allocation sum.
 * Invariant D (subledger ↔ source, suppliers): suppliers.current_balance
 *   equals the supplier_ledger chain balance.
 * Invariant E (stock ↔ batches): stock_balances.quantity equals the sum of
 *   quantity_remaining across stock_batches for the same item/warehouse.
 *
 * The invariants are exercised over a full lifecycle driven through real
 * endpoints: invoice → payment → partial return (refund disposition) →
 * cancel, plus purchase → supplier payment → purchase return, then
 * re-checked after each destructive step.
 *
 * Double-fire concurrency: every destructive endpoint is called twice
 * back-to-back (simulating a retried submit / double click — no real
 * parallelism, but better-sqlite3 serializes anyway, so this exercises the
 * same server-side guard path). The second call must fail with a 4xx and
 * the invariants must hold.
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import app from '../app';
import db from '../config/database';
import { expectAllInvariantsHold, arImbalances, apImbalances, cashImbalances, inventoryImbalances, glImbalances, stockImbalances, customerArImbalances, supplierApImbalances, type Violation } from './helpers/accountingInvariants';
import AccountingService from '../services/accountingService';
import StockMovementModel from '../models/StockMovement';

const TEST_PASSWORD = process.env.TEST_ADMIN_PASSWORD;
if (!TEST_PASSWORD) {
  throw new Error('TEST_ADMIN_PASSWORD environment variable must be set for integration tests.');
}

let token: string;
let seq = 0;

beforeAll(async () => {
  const admin = db.prepare(`SELECT id FROM users WHERE username = 'inv-admin'`).get() as
    | { id: number }
    | undefined;
  if (!admin) {
    db.prepare(`
      INSERT INTO users (username, email, password_hash, full_name, role, is_active)
      VALUES ('inv-admin', 'inv-admin@test.local', ?, 'INV Admin', 'admin', 1)
    `).run(bcrypt.hashSync(TEST_PASSWORD, 10));
  }
  const login = await request(app)
    .post('/api/auth/login')
    .send({ username: 'inv-admin', password: TEST_PASSWORD });
  if (login.status !== 200) {
    throw new Error(`Admin login failed: ${login.status} ${JSON.stringify(login.body)}`);
  }
  const cookies = login.headers['set-cookie'] ?? [];
  const cookieList = Array.isArray(cookies) ? cookies : [cookies];
  const tokenCookie = cookieList.find((c: string) => c.startsWith('token='));
  if (!tokenCookie) throw new Error('Login did not return a token cookie');
  token = tokenCookie.split(';')[0];
});

// ---------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------

async function createCustomer(): Promise<number> {
  seq += 1;
  const res = await request(app)
    .post('/api/customers')
    .set('Cookie', token)
    .send({
      customer_name: `INV Cust ${seq}`,
      customer_code: `INV-C-${seq}`,
      phone: '0300-0000000',
    });
  const body = res.body?.data ?? res.body;
  if (res.status !== 201 && res.status !== 200) {
    throw new Error(`createCustomer: ${res.status} ${JSON.stringify(res.body)}`);
  }
  return body.id as number;
}

async function createItemWithStock(qty: number): Promise<number> {
  seq += 1;
  const itemRes = await request(app)
    .post('/api/inventory/items')
    .set('Cookie', token)
    .send({
      item_code: `INV-IT-${seq}`,
      item_name: `INV Item ${seq}`,
      unit_of_measure: 'pcs',
      current_stock: 0,
    });
  const item = itemRes.body?.data ?? itemRes.body;
  if (itemRes.status !== 201 && itemRes.status !== 200) {
    throw new Error(`createItem: ${itemRes.status} ${JSON.stringify(itemRes.body)}`);
  }
  const itemId = item.id as number;

  // Stock via a direct batch + balance insert is NOT used — drive through
  // the app: create a supplier purchase and receive nothing else.
  return itemId;
}

/**
 * Opening stock injected straight into stock_batches / stock_balances has no
 * journal behind it, so it made GL 1200 permanently disagree with operational
 * inventory value and forced every scenario to skip the inventory invariant.
 * Post the matching opening entry so the invariant is actually measurable.
 */
function postOpeningInventoryGL(amount: number, label: string): void {
  const inventory = AccountingService.getAccountByCode(db, '1200');
  const capital = AccountingService.getAccountByCode(db, '3200');
  if (!inventory || !capital) throw new Error('Chart of accounts is missing 1200 or 3200');
  AccountingService.postEntry(db, {
    entry_date: '2026-09-01',
    description: `Opening stock — ${label}`,
    reference_type: 'OPENING_STOCK',
    reference_id: null,
    lines: [
      { account_id: inventory.id, debit: amount, description: `Opening inventory ${label}` },
      { account_id: capital.id, credit: amount, description: `Opening stock funded by capital ${label}` },
    ],
  });
}

async function seedStock(itemId: number, warehouseId: number, qty: number, unitCost: number): Promise<void> {
  const seeded = db.prepare(`
    INSERT INTO stock_batches (
      batch_no, item_id, source_type, source_id,
      quantity_original, quantity_remaining, unit_cost, received_date
    ) VALUES ('INV-SEED-' || ?, ?, 'OPENING', 0, ?, ?, ?, '2026-09-01')
  `).run(seq, itemId, qty, qty, unitCost);
  db.prepare(`
    INSERT INTO stock_balances (item_id, warehouse_id, quantity_physical) VALUES (?, ?, ?)
  `).run(itemId, warehouseId, qty);
  // The app's own OPENING path mirrors its batch into the warehouse DEFAULT bin
  // (StockMovement.recordMovement). Without that row the sale of this batch has
  // no bin coverage, so it records no draw and the return of its line is
  // refused as a no-draw line.
  StockMovementModel.syncBatchStockByLocationForNewBatch(
    Number(seeded.lastInsertRowid), warehouseId, qty, db);
  postOpeningInventoryGL(qty * unitCost, `item ${itemId}`);
}

async function getFirstWarehouseId(): Promise<number> {
  const wh = db.prepare(`SELECT id FROM warehouses ORDER BY id LIMIT 1`).get() as { id: number };
  return wh.id;
}

// ---------------------------------------------------------------------
// Invariant lifecycle test
// ---------------------------------------------------------------------

function expectOperationStatus(
  response: { readonly status: number; readonly body: unknown },
  operation: string,
  acceptedStatuses: readonly number[] = [201, 200],
): void {
  if (!acceptedStatuses.includes(response.status)) {
    throw new Error(`${operation}: ${response.status} ${JSON.stringify(response.body)}`);
  }
}

describe('Accounting invariants over a full lifecycle', () => {
  it('holds after invoice → payment → return → cancel; purchase → payment → return', async () => {
    // --- Baseline before any of our activity.
    expectAllInvariantsHold('baseline');

    // Seed owner capital so the cash account can cover outflows (the GL
    // funds guard rejects payments when cash is negative).
    const capRes = await request(app)
      .post('/api/owner-equity/capital')
        .set('Idempotency-Key', `patch-accountingInva-0-${Date.now()}-${Math.floor(Math.random() * 1e6)}`)
      .set('Cookie', token)
      .send({ capital_date: '2026-09-01', amount: 10000 });
    expectOperationStatus(capRes, 'capital');
    expectAllInvariantsHold('after capital');

    // --- Sales side -----------------------------------------------------
    const customerId = await createCustomer();
    const warehouseId = await getFirstWarehouseId();
    const itemId = await createItemWithStock(0);
    await seedStock(itemId, warehouseId, 100, 10);

    const invRes = await request(app)
      .post('/api/invoices')
      .set('Idempotency-Key', `patch-accountingInvari-1-${Date.now()}-${Math.floor(Math.random() * 1e6)}`)
      .set('Cookie', token)
      .send({
        invoice_no: `INV-AI-${seq}`,
        customer_id: customerId,
        invoice_date: '2026-09-12',
        warehouse_id: warehouseId,
        items: [{ item_id: itemId, quantity: 10, unit_price: 15, warehouse_id: warehouseId }],
      });
    const invoice = invRes.body?.data ?? invRes.body;
    expectOperationStatus(invRes, 'createInvoice');
    expectAllInvariantsHold('after invoice');

    // Pay 100 of the 150 invoice.
    const payRes = await request(app)
      .post('/api/payments')
      .set('Idempotency-Key', `patch-accountingInvari-2-${Date.now()}-${Math.floor(Math.random() * 1e6)}`)
      .set('Cookie', token)
      .send({
        customer_id: customerId,
        payment_date: '2026-09-12',
        amount: 100,
        payment_method: 'cash',
        invoice_allocations: [{ invoice_id: invoice.id, amount: 100 }],
      });
    expectOperationStatus(payRes, 'payment');
    expectAllInvariantsHold('after payment');

    // ACC-18: Partial return of 4 units (60 of 150) with disposition 'refund'
    // must be REJECTED because the customer only paid 100, kept 90 of goods,
    // so remaining settlement capacity is 10 — not 60.
    const invoiceItem = db.prepare(
      'SELECT id FROM invoice_items WHERE invoice_id = ? ORDER BY id LIMIT 1'
    ).get(invoice.id) as { id: number };
    const retRes = await request(app)
      .post(`/api/invoices/${invoice.id}/return`)
      .set('Idempotency-Key', `patch-accountingInvari-3-${Date.now()}-${Math.floor(Math.random() * 1e6)}`)
      .set('Cookie', token)
      .send({
        disposition: 'refund',
        items: [{ invoice_item_id: invoiceItem.id, return_quantity: 4 }],
      });
    // 400: refund 60 exceeds settlement capacity 10 (paid 100, goods kept 90)
    expect(retRes.status).toBe(400);
    expect(retRes.body.error).toMatch(/exceeds remaining settlement capacity/);
    expectAllInvariantsHold('after rejected return');

    // C1 blocks cancelling an invoice with recorded payments — void the
    // remaining 40 allocation's payment first, then cancel.
    const leftover = db.prepare(`
      SELECT DISTINCT pa.payment_id AS id
      FROM payment_allocations pa
      JOIN payments p ON p.id = pa.payment_id
      WHERE pa.invoice_id = ? AND pa.voided_at IS NULL AND p.voided_at IS NULL
    `).all(invoice.id) as Array<{ id: number }>;
    for (const p of leftover) {
      const voidRes = await request(app).delete(`/api/payments/${p.id}`).set('Cookie', token);
      expectOperationStatus(voidRes, 'void leftover payment', [200, 204]);
    }
    expectAllInvariantsHold('after voiding leftover payment');

    // Note: the returned invoice cannot be cancelled (rule 5: returned
    // documents lock) — there is no invoice-return void endpoint by design;
    // corrections flow through additional returns. Cancel is exercised on
    // a separate unreturned invoice below.

    const customerId2 = await createCustomer();
    seq += 1;
    const inv2Res = await request(app)
      .post('/api/invoices')
      .set('Idempotency-Key', `patch-accountingInvari-4-${Date.now()}-${Math.floor(Math.random() * 1e6)}`)
      .set('Cookie', token)
      .send({
        invoice_no: `INV-AI-${seq}`,
        customer_id: customerId2,
        invoice_date: '2026-09-12',
        warehouse_id: warehouseId,
        items: [{ item_id: itemId, quantity: 2, unit_price: 15, warehouse_id: warehouseId }],
      });
    const invoice2 = inv2Res.body?.data ?? inv2Res.body;
    expectOperationStatus(inv2Res, 'createInvoice2');

    // Cancel the untouched invoice (C1 path).
    const cancelRes = await request(app)
      .put(`/api/invoices/${invoice2.id}/cancel`)
      .set('Cookie', token)
      .send({});
    expectOperationStatus(cancelRes, 'cancel', [200]);
    expectAllInvariantsHold('after invoice cancel');

    // --- Purchase side ---------------------------------------------------
    const supRes = await request(app)
      .post('/api/suppliers')
      .set('Cookie', token)
      .send({ supplier_name: `INV Sup ${seq}`, supplier_code: `INV-S-${seq}` });
    const supplier = supRes.body?.data ?? supRes.body;
    expectOperationStatus(supRes, 'createSupplier');

    const poRes = await request(app)
      .post('/api/purchase-orders')
      .set('Cookie', token)
      .send({
        supplier_id: supplier.id,
        po_date: '2026-09-12',
        items: [{ item_id: itemId, quantity: 20, unit_price: 8 }],
      });
    const po = poRes.body?.data ?? poRes.body;
    expectOperationStatus(poRes, 'createPO');
    await request(app).post(`/api/purchase-orders/${po.id}/status`)
      .set('Cookie', token).send({ status: 'Submitted' });
    expectAllInvariantsHold('after PO (no GL yet)');

    // Supplier payment.
    const supPay = await request(app)
      .post('/api/payments')
      .set('Idempotency-Key', `patch-accountingInvari-5-${Date.now()}-${Math.floor(Math.random() * 1e6)}`)
      .set('Cookie', token)
      .send({
        supplier_id: supplier.id,
        payment_date: '2026-09-12',
        amount: 80,
        payment_method: 'cash',
        po_allocations: [{ po_id: po.id, amount: 80 }],
      });
    expectOperationStatus(supPay, 'supplier payment');
    expectAllInvariantsHold('after supplier payment');

    // PO cancel after payment — payment must be handled (C3).
    const poCancel = await request(app)
      .post(`/api/purchase-orders/${po.id}/status`)
      .set('Cookie', token)
      .send({ status: 'Cancelled' });
    expectOperationStatus(poCancel, 'PO cancel', [200]);
    expectAllInvariantsHold('after PO cancel');
  });
});

// ---------------------------------------------------------------------
// Double-fire concurrency tests
// ---------------------------------------------------------------------

async function paidInvoiceFixture(): Promise<{ invoiceId: number; customerId: number; itemId: number; paymentId: number; warehouseId: number }> {
  const customerId = await createCustomer();
  const warehouseId = await getFirstWarehouseId();
  const itemId = await createItemWithStock(0);
  await seedStock(itemId, warehouseId, 50, 10);

  seq += 1;
  const invRes = await request(app)
    .post('/api/invoices')
    .set('Idempotency-Key', `patch-accountingInvari-6-${Date.now()}-${Math.floor(Math.random() * 1e6)}`)
    .set('Cookie', token)
    .send({
      invoice_no: `INV-AI-${seq}`,
      customer_id: customerId,
      invoice_date: '2026-09-12',
      warehouse_id: warehouseId,
      items: [{ item_id: itemId, quantity: 5, unit_price: 20, warehouse_id: warehouseId }],
    });
  const invoice = invRes.body?.data ?? invRes.body;

  const payRes = await request(app)
    .post('/api/payments')
    .set('Idempotency-Key', `patch-accountingInvari-7-${Date.now()}-${Math.floor(Math.random() * 1e6)}`)
    .set('Cookie', token)
    .send({
      customer_id: customerId,
      payment_date: '2026-09-12',
      amount: 100,
      payment_method: 'cash',
      invoice_allocations: [{ invoice_id: invoice.id, amount: 100 }],
    });
  const payment = payRes.body?.data ?? payRes.body;

  return { invoiceId: invoice.id, customerId, itemId, paymentId: payment.id, warehouseId };
}

describe('Double-fire rejection on destructive endpoints', () => {
  it('cancelling an invoice twice: second attempt 4xx, invariants hold', async () => {
    const f = await paidInvoiceFixture();
    expectAllInvariantsHold('double-cancel fixture');

    // C1 blocks cancelling a paid invoice — void the payment first.
    const voidRes = await request(app).delete(`/api/payments/${f.paymentId}`)
      .set('Cookie', token);
    expect([200, 204]).toContain(voidRes.status);

    const first = await request(app).put(`/api/invoices/${f.invoiceId}/cancel`)
      .set('Cookie', token).send({});
    expect(first.status).toBe(200);

    const second = await request(app).put(`/api/invoices/${f.invoiceId}/cancel`)
      .set('Cookie', token).send({});
    expect(second.status).toBeGreaterThanOrEqual(400);
    expect(second.status).toBeLessThan(500);
    expectAllInvariantsHold('after double cancel');
  });

  it('deleting a payment twice: second attempt 4xx, invariants hold', async () => {
    const f = await paidInvoiceFixture();
    const first = await request(app).delete(`/api/payments/${f.paymentId}`)
      .set('Cookie', token);
    expect([200, 204]).toContain(first.status);
    expectAllInvariantsHold('after payment delete 1');

    const second = await request(app).delete(`/api/payments/${f.paymentId}`)
      .set('Cookie', token);
    expect(second.status).toBeGreaterThanOrEqual(400);
    expect(second.status).toBeLessThan(500);
    expectAllInvariantsHold('after payment delete 2');
  });

  it('cancelling a PO twice: second attempt 4xx, invariants hold', async () => {
    const supRes = await request(app).post('/api/suppliers').set('Cookie', token)
      .send({ supplier_name: `DF Sup ${seq}`, supplier_code: `DF-S-${seq}` });
    const supplier = supRes.body?.data ?? supRes.body;
    const itemId = await createItemWithStock(0);

    const poRes = await request(app).post('/api/purchase-orders').set('Cookie', token)
      .send({ supplier_id: supplier.id, po_date: '2026-09-12',
              items: [{ item_id: itemId, quantity: 3, unit_price: 5 }] });
    const po = poRes.body?.data ?? poRes.body;
    await request(app).post(`/api/purchase-orders/${po.id}/status`)
      .set('Cookie', token).send({ status: 'Submitted' });

    const first = await request(app).post(`/api/purchase-orders/${po.id}/status`)
      .set('Cookie', token).send({ status: 'Cancelled' });
    expect(first.status).toBe(200);

    const second = await request(app).post(`/api/purchase-orders/${po.id}/status`)
      .set('Cookie', token).send({ status: 'Cancelled' });
    expect(second.status).toBeGreaterThanOrEqual(400);
    expect(second.status).toBeLessThan(500);
    expectAllInvariantsHold('after double PO cancel');
  });

  // Phase 5 expansion: GRN void, transfer void, count correction.

  it('voiding a goods receipt twice: second attempt 4xx, invariants hold', async () => {
    const supRes = await request(app).post('/api/suppliers').set('Cookie', token)
      .send({ supplier_name: `GRN Sup ${seq}`, supplier_code: `GRN-S-${seq}` });
    const supplier = supRes.body?.data ?? supRes.body;
    const warehouseId = await getFirstWarehouseId();
    const itemId = await createItemWithStock(0);

    const poRes = await request(app).post('/api/purchase-orders').set('Cookie', token)
      .send({ supplier_id: supplier.id, po_date: '2026-09-12',
              items: [{ item_id: itemId, quantity: 8, unit_price: 6 }] });
    const po = poRes.body?.data ?? poRes.body;
    const poItem = db.prepare('SELECT id FROM purchase_order_items WHERE po_id = ?')
      .get(po.id) as { id: number };
    await request(app).post(`/api/purchase-orders/${po.id}/status`)
      .set('Cookie', token).send({ status: 'Submitted' });

    const recRes = await request(app)
      .post(`/api/purchase-orders/${po.id}/receipts`)
      .set('Idempotency-Key', `patch-accountingInvari-8-${Date.now()}-${Math.floor(Math.random() * 1e6)}`)
      .set('Cookie', token)
      .send({ receipt_date: '2026-09-12', warehouse_id: warehouseId,
              items: [{ po_item_id: poItem.id, received_quantity: 8 }] });
    const receipt = recRes.body?.data ?? recRes.body;
    expect(recRes.status === 201 || recRes.status === 200).toBe(true);
    expectAllInvariantsHold('after goods receipt');

    const first = await request(app)
      .post(`/api/purchase-orders/${po.id}/receipts/${receipt.id}/void`)
      .set('Cookie', token).send({ reason: 'test void' });
    expect(first.status).toBe(200);
    expectAllInvariantsHold('after GRN void 1');

    const second = await request(app)
      .post(`/api/purchase-orders/${po.id}/receipts/${receipt.id}/void`)
      .set('Cookie', token).send({});
    expect(second.status).toBeGreaterThanOrEqual(400);
    expect(second.status).toBeLessThan(500);
    expectAllInvariantsHold('after GRN void 2');
  });

  it('voiding a stock transfer twice: second attempt 4xx, invariants hold', async () => {
    const warehouseId = await getFirstWarehouseId();
    const whRes = await request(app).post('/api/inventory/warehouses')
      .set('Cookie', token)
      .send({ warehouse_name: `XFER WH ${seq}`, warehouse_code: `XFER-WH-${seq}` });
    const destWh = whRes.body?.data ?? whRes.body;
    const destId = destWh.id as number;
    const itemId = await createItemWithStock(0);

    // Seed 20 units in the source warehouse.
    await seedStock(itemId, warehouseId, 20, 5);

    const xferRes = await request(app)
      .post('/api/inventory/stock-transfers')
      .set('Idempotency-Key', `inv-${Date.now()}-${Math.floor(Math.random()*1e6)}`)
      .set('Cookie', token)
      .send({
        item_id: itemId,
        from_warehouse_id: warehouseId,
        to_warehouse_id: destId,
        quantity: 5,
        movement_date: '2026-09-12',
      });
    const xfer = xferRes.body?.data ?? xferRes.body;
    if (xferRes.status !== 201 && xferRes.status !== 200) {
      throw new Error(`transfer: ${xferRes.status} ${JSON.stringify(xferRes.body)}`);
    }
    expectAllInvariantsHold('after transfer');

    // The transfer response carries the OUT movement number (movement_no);
    // fall back to the latest TRANSFER OUT leg for this item.
    let outMovementNo: string | undefined = xfer.movement_no ?? xfer.movementNo;
    if (!outMovementNo) {
      const leg = db.prepare(`
        SELECT movement_no FROM stock_movements
        WHERE movement_type = 'TRANSFER' AND quantity < 0 AND item_id = ?
        ORDER BY id DESC LIMIT 1
      `).get(itemId) as { movement_no: string } | undefined;
      outMovementNo = leg?.movement_no;
    }
    if (!outMovementNo) throw new Error('No transfer OUT leg found after create');

    const first = await request(app)
      .post(`/api/inventory/stock-transfers/${encodeURIComponent(outMovementNo)}/void`)
      .set('Cookie', token).send({});
    expect(first.status).toBe(200);
    expectAllInvariantsHold('after transfer void 1');

    const second = await request(app)
      .post(`/api/inventory/stock-transfers/${encodeURIComponent(outMovementNo)}/void`)
      .set('Cookie', token).send({});
    expect(second.status).toBeGreaterThanOrEqual(400);
    expect(second.status).toBeLessThan(500);
    expectAllInvariantsHold('after transfer void 2');
  });

  it('correcting a physical count twice: second attempt 4xx, invariants hold', async () => {
    const warehouseId = await getFirstWarehouseId();
    const itemId = await createItemWithStock(0);
    await seedStock(itemId, warehouseId, 20, 10);

    // Drive a count session through the model (same as countCorrection tests).
    const PhysicalCountModel = (await import('../models/PhysicalCount')).default;
    const countId = PhysicalCountModel.create({ warehouse_id: warehouseId }, 1, db);
    PhysicalCountModel.recordCount(countId, itemId, 12, 1, null, db);
    PhysicalCountModel.completeCount(countId, 1, db);
    expectAllInvariantsHold('after count completion (shortage −8)');

    const first = await request(app)
      .post(`/api/inventory/physical-counts/${countId}/correct`)
      .set('Cookie', token)
      .send({ corrections: [{ item_id: itemId, counted_quantity: 18 }] });
    expect(first.status).toBe(200);
    expectAllInvariantsHold('after count correction 1');

    const second = await request(app)
      .post(`/api/inventory/physical-counts/${countId}/correct`)
      .set('Cookie', token)
      .send({ corrections: [{ item_id: itemId, counted_quantity: 20 }] });
    expect(second.status).toBeGreaterThanOrEqual(400);
    expect(second.status).toBeLessThan(500);
    expectAllInvariantsHold('after count correction 2');

    // Stock nets to the corrected quantity.
    const bal = (db.prepare(
      'SELECT quantity_physical AS quantity FROM stock_balances WHERE item_id = ? AND warehouse_id = ?'
    ).get(itemId, warehouseId) as { quantity: number }).quantity;
    expect(bal).toBeCloseTo(18, 6);
  });
});

// ---------------------------------------------------------------------
// Reconciliation invariants F–I: GL ↔ operational-balance checks
// ---------------------------------------------------------------------

describe('Reconciliation invariants F-I over transaction lifecycle', () => {
  let supSeq = 0;
  let custSeq = 0;
  let itSeq = 0;
  let seedCounter = 0;

  async function makeSupplier(): Promise<number> {
    supSeq += 1;
    const res = await request(app).post('/api/suppliers').set('Cookie', token)
      .send({ supplier_name: `FI-Sup-${supSeq}`, supplier_code: `FI-S-${supSeq}` });
    return (res.body?.data ?? res.body).id as number;
  }

  async function makeCustomer(): Promise<number> {
    custSeq += 1;
    const res = await request(app).post('/api/customers').set('Cookie', token)
      .send({ customer_name: `FI-Cust-${custSeq}`, customer_code: `FI-C-${custSeq}`, phone: '0300-0000000' });
    return (res.body?.data ?? res.body).id as number;
  }

  async function makeItem(): Promise<number> {
    itSeq += 1;
    const res = await request(app).post('/api/inventory/items').set('Cookie', token)
      .send({ item_code: `FI-IT-${itSeq}`, item_name: `FI Item ${itSeq}`, unit_of_measure: 'pcs', current_stock: 0 });
    return (res.body?.data ?? res.body).id as number;
  }

  async function whId(): Promise<number> {
    return (db.prepare('SELECT id FROM warehouses ORDER BY id LIMIT 1').get() as { id: number }).id;
  }

  function uniqueSeed(itemId: number, warehouseId: number, qty: number, unitCost: number): void {
    seedCounter += 1;
    const batchNo = `FI-SEED-${seedCounter}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const seeded = db.prepare(`
      INSERT INTO stock_batches (
        batch_no, item_id, source_type, source_id,
        quantity_original, quantity_remaining, unit_cost, received_date
      ) VALUES (?, ?, 'OPENING', 0, ?, ?, ?, '2026-09-01')
    `).run(batchNo, itemId, qty, qty, unitCost);
    db.prepare(`INSERT OR REPLACE INTO stock_balances (item_id, warehouse_id, quantity_physical) VALUES (?, ?, ?)`)
      .run(itemId, warehouseId, qty);
    // The app's own OPENING path mirrors its batch into the warehouse DEFAULT
    // bin (StockMovement.recordMovement). A fixture batch seeded WITHOUT that
    // row is a shape no ADD path produces: it has no bin coverage, so a sale
    // cannot record a draw and the return of the line is refused as a
    // no-draw line. Seed the same two rows the app seeds.
    StockMovementModel.syncBatchStockByLocationForNewBatch(
      Number(seeded.lastInsertRowid), warehouseId, qty, db);
    postOpeningInventoryGL(qty * unitCost, `item ${itemId}`);
  }

  function apSnapshot(): Violation[] { return apImbalances(); }

  // GL 1200 (Inventory) vs batch value is now asserted here, via
  // inventoryImbalances() in checkF_I. It previously was not asserted anywhere
  // in the suite: expectAllInvariantsHold covers A-E only, and
  // inventoryImbalances had zero call sites, so the one invariant carrying the
  // -1533.20 class of divergence was never checked on any database. That is
  // what let the purchase-return double-credit below reach a green suite.
  //
  // The "+25 residual" this comment used to describe no longer reproduces. It
  // was a physical-count shortage whose GL leg was valued at the snapshot
  // unit_cost while the batch moved at the consumed layer cost;
  // PhysicalCount.ts:411-422 now values shortages at the ACTUAL consumed FIFO
  // layer costs. Verified on a clean database at 17/17 checkpoints in this
  // file, including 'after count completion' and 'after stock adjustment'.
  // See server/docs/stock-authority-map.md.

  function checkF_I_core(label: string) {
    expect(apImbalances()).toEqual([]);
    expect(cashImbalances()).toEqual([]);
    void label;
  }

  function checkF_I(label: string) {
    expect(arImbalances()).toEqual([]);
    expect(apImbalances()).toEqual([]);
    expect(cashImbalances()).toEqual([]);
    expect(inventoryImbalances()).toEqual([]);
    void label;
  }

  // 1. Direct purchase (cash PO receipt with supplier)
  it('1. direct purchase — invariants hold', async () => {
    apSnapshot();
    checkF_I('baseline');
    const supplierId = await makeSupplier();
    const warehouseId = await whId();
    const itemId = await makeItem();
    const poRes = await request(app).post('/api/purchase-orders').set('Cookie', token)
      .send({ supplier_id: supplierId, po_date: '2026-09-15', items: [{ item_id: itemId, quantity: 5, unit_price: 20 }] });
    const po = poRes.body?.data ?? poRes.body;
    expect([200, 201]).toContain(poRes.status);

    await request(app).post(`/api/purchase-orders/${po.id}/status`)
      .set('Cookie', token).send({ status: 'Submitted' });

    const poItem = db.prepare('SELECT id FROM purchase_order_items WHERE po_id = ?').get(po.id) as { id: number };
    const recRes = await request(app).post(`/api/purchase-orders/${po.id}/receipts`)
      .set('Idempotency-Key', `patch-accountingInvari-1-${Date.now()}-${Math.floor(Math.random() * 1e6)}`)
      .set('Cookie', token)
      .send({ receipt_date: '2026-09-15', warehouse_id: warehouseId, items: [{ po_item_id: poItem.id, received_quantity: 5 }] });
    expect([200, 201]).toContain(recRes.status);
    checkF_I('after direct purchase');
  });

  // 2. PO receipt
  it('2. PO receipt — invariants hold', async () => {
    const supplierId = await makeSupplier();
    const warehouseId = await whId();
    const itemId = await makeItem();
    const poRes = await request(app).post('/api/purchase-orders').set('Cookie', token)
      .send({ supplier_id: supplierId, po_date: '2026-09-15', items: [{ item_id: itemId, quantity: 10, unit_price: 15 }] });
    const po = poRes.body?.data ?? poRes.body;
    await request(app).post(`/api/purchase-orders/${po.id}/status`)
      .set('Cookie', token).send({ status: 'Submitted' });

    const poItem = db.prepare('SELECT id FROM purchase_order_items WHERE po_id = ?').get(po.id) as { id: number };
    const recRes = await request(app).post(`/api/purchase-orders/${po.id}/receipts`)
      .set('Idempotency-Key', `patch-accountingInvari-2-${Date.now()}-${Math.floor(Math.random() * 1e6)}`)
      .set('Cookie', token)
      .send({ receipt_date: '2026-09-15', warehouse_id: warehouseId, items: [{ po_item_id: poItem.id, received_quantity: 10 }] });
    expect([200, 201]).toContain(recRes.status);
    checkF_I('after PO receipt');
  });

  // 3. Sale (invoice) + payment
  it('3. sale — invariants hold', async () => {
    const apBefore = apSnapshot();
    const customerId = await makeCustomer();
    const warehouseId = await whId();
    const itemId = await makeItem();
    uniqueSeed(itemId, warehouseId, 20, 10);

    const invRes = await request(app).post('/api/invoices')
      .set('Idempotency-Key', `patch-accountingInvari-3-${Date.now()}-${Math.floor(Math.random() * 1e6)}`)
      .set('Cookie', token)
      .send({
        invoice_no: `FI-INV-${itSeq}-S3`, customer_id: customerId, invoice_date: '2026-09-15',
        warehouse_id: warehouseId, items: [{ item_id: itemId, quantity: 5, unit_price: 20, warehouse_id: warehouseId }],
      });
    const invoice = invRes.body?.data ?? invRes.body;
    expect([200, 201]).toContain(invRes.status);
    checkF_I('after invoice');
    expect(apSnapshot()).toEqual(apBefore);

    const payRes = await request(app).post('/api/payments')
      .set('Idempotency-Key', `patch-accountingInvari-4-${Date.now()}-${Math.floor(Math.random() * 1e6)}`)
      .set('Cookie', token)
      .send({ customer_id: customerId, payment_date: '2026-09-15', amount: 100, payment_method: 'cash',
              invoice_allocations: [{ invoice_id: invoice.id, amount: 100 }] });
    expect([200, 201]).toContain(payRes.status);
    checkF_I('after payment');
    expect(apSnapshot()).toEqual(apBefore);
  });

  // 4. Partial payment
  it('4. partial payment — invariants hold', async () => {
    const apBefore = apSnapshot();
    const customerId = await makeCustomer();
    const warehouseId = await whId();
    const itemId = await makeItem();
    uniqueSeed(itemId, warehouseId, 20, 10);

    const invRes = await request(app).post('/api/invoices')
      .set('Idempotency-Key', `patch-accountingInvari-5-${Date.now()}-${Math.floor(Math.random() * 1e6)}`)
      .set('Cookie', token)
      .send({
        invoice_no: `FI-INV-${itSeq}-S4`, customer_id: customerId, invoice_date: '2026-09-15',
        warehouse_id: warehouseId, items: [{ item_id: itemId, quantity: 5, unit_price: 20, warehouse_id: warehouseId }],
      });
    const invoice = invRes.body?.data ?? invRes.body;
    expect([200, 201]).toContain(invRes.status);

    const payRes = await request(app).post('/api/payments')
      .set('Idempotency-Key', `patch-accountingInvari-6-${Date.now()}-${Math.floor(Math.random() * 1e6)}`)
      .set('Cookie', token)
      .send({ customer_id: customerId, payment_date: '2026-09-15', amount: 40, payment_method: 'cash',
              invoice_allocations: [{ invoice_id: invoice.id, amount: 40 }] });
    expect([200, 201]).toContain(payRes.status);
    checkF_I('after partial payment');
    expect(apSnapshot()).toEqual(apBefore);
  });

  // 5. Return (refund disposition)
  it('5. return with refund — invariants hold', async () => {
    const apBefore = apSnapshot();
    const customerId = await makeCustomer();
    const warehouseId = await whId();
    const itemId = await makeItem();
    uniqueSeed(itemId, warehouseId, 30, 10);

    const invRes = await request(app).post('/api/invoices')
      .set('Idempotency-Key', `patch-accountingInvari-7-${Date.now()}-${Math.floor(Math.random() * 1e6)}`)
      .set('Cookie', token)
      .send({
        invoice_no: `FI-INV-${itSeq}-S5`, customer_id: customerId, invoice_date: '2026-09-15',
        warehouse_id: warehouseId, items: [{ item_id: itemId, quantity: 10, unit_price: 20, warehouse_id: warehouseId }],
      });
    const invoice = invRes.body?.data ?? invRes.body;
    expect([200, 201]).toContain(invRes.status);

    const payRes = await request(app).post('/api/payments')
      .set('Idempotency-Key', `patch-accountingInvari-8-${Date.now()}-${Math.floor(Math.random() * 1e6)}`)
      .set('Cookie', token)
      .send({ customer_id: customerId, payment_date: '2026-09-15', amount: 200, payment_method: 'cash',
              invoice_allocations: [{ invoice_id: invoice.id, amount: 200 }] });
    expect([200, 201]).toContain(payRes.status);
    checkF_I('after full payment');
    expect(apSnapshot()).toEqual(apBefore);

    const invItem = db.prepare('SELECT id FROM invoice_items WHERE invoice_id = ? ORDER BY id LIMIT 1')
      .get(invoice.id) as { id: number };
    const retRes = await request(app).post(`/api/invoices/${invoice.id}/return`)
      .set('Idempotency-Key', `patch-accountingInvari-9-${Date.now()}-${Math.floor(Math.random() * 1e6)}`)
      .set('Cookie', token)
      .send({ disposition: 'refund', items: [{ invoice_item_id: invItem.id, return_quantity: 3 }] });
    expect([200, 201]).toContain(retRes.status);
    checkF_I('after return refund');
    expect(apSnapshot()).toEqual(apBefore);
  });

  // 6. Repeated return on same invoice
  it('6. repeated return — invariants hold', async () => {
    const apBefore = apSnapshot();
    const customerId = await makeCustomer();
    const warehouseId = await whId();
    const itemId = await makeItem();
    uniqueSeed(itemId, warehouseId, 30, 10);

    const invRes = await request(app).post('/api/invoices')
      .set('Idempotency-Key', `patch-accountingInvari-10-${Date.now()}-${Math.floor(Math.random() * 1e6)}`)
      .set('Cookie', token)
      .send({
        invoice_no: `FI-INV-${itSeq}-S6`, customer_id: customerId, invoice_date: '2026-09-15',
        warehouse_id: warehouseId, items: [{ item_id: itemId, quantity: 10, unit_price: 20, warehouse_id: warehouseId }],
      });
    const invoice = invRes.body?.data ?? invRes.body;
    expect([200, 201]).toContain(invRes.status);

    const payRes = await request(app).post('/api/payments')
      .set('Idempotency-Key', `patch-accountingInvari-11-${Date.now()}-${Math.floor(Math.random() * 1e6)}`)
      .set('Cookie', token)
      .send({ customer_id: customerId, payment_date: '2026-09-15', amount: 200, payment_method: 'cash',
              invoice_allocations: [{ invoice_id: invoice.id, amount: 200 }] });
    expect([200, 201]).toContain(payRes.status);

    const invItem = db.prepare('SELECT id FROM invoice_items WHERE invoice_id = ? ORDER BY id LIMIT 1')
      .get(invoice.id) as { id: number };

    const ret1 = await request(app).post(`/api/invoices/${invoice.id}/return`)
      .set('Idempotency-Key', `patch-accountingInvari-12-${Date.now()}-${Math.floor(Math.random() * 1e6)}`)
      .set('Cookie', token)
      .send({ disposition: 'refund', items: [{ invoice_item_id: invItem.id, return_quantity: 2 }] });
    expect([200, 201]).toContain(ret1.status);
    checkF_I('after first return');
    expect(apSnapshot()).toEqual(apBefore);

    const ret2 = await request(app).post(`/api/invoices/${invoice.id}/return`)
      .set('Idempotency-Key', `patch-accountingInvari-13-${Date.now()}-${Math.floor(Math.random() * 1e6)}`)
      .set('Cookie', token)
      .send({ disposition: 'refund', items: [{ invoice_item_id: invItem.id, return_quantity: 2 }] });
    expect([200, 201]).toContain(ret2.status);
    checkF_I('after repeated return');
    expect(apSnapshot()).toEqual(apBefore);
  });

  // 7. Payment void
  it('7. payment void — invariants hold', async () => {
    const apBefore = apSnapshot();
    const customerId = await makeCustomer();
    const warehouseId = await whId();
    const itemId = await makeItem();
    uniqueSeed(itemId, warehouseId, 20, 10);

    const invRes = await request(app).post('/api/invoices')
      .set('Idempotency-Key', `patch-accountingInvari-14-${Date.now()}-${Math.floor(Math.random() * 1e6)}`)
      .set('Cookie', token)
      .send({
        invoice_no: `FI-INV-${itSeq}-S7`, customer_id: customerId, invoice_date: '2026-09-15',
        warehouse_id: warehouseId, items: [{ item_id: itemId, quantity: 5, unit_price: 20, warehouse_id: warehouseId }],
      });
    const invoice = invRes.body?.data ?? invRes.body;
    expect([200, 201]).toContain(invRes.status);

    const payRes = await request(app).post('/api/payments')
      .set('Idempotency-Key', `patch-accountingInvari-15-${Date.now()}-${Math.floor(Math.random() * 1e6)}`)
      .set('Cookie', token)
      .send({ customer_id: customerId, payment_date: '2026-09-15', amount: 80, payment_method: 'cash',
              invoice_allocations: [{ invoice_id: invoice.id, amount: 80 }] });
    const payment = payRes.body?.data ?? payRes.body;
    expect([200, 201]).toContain(payRes.status);
    checkF_I('after payment');
    expect(apSnapshot()).toEqual(apBefore);

    const voidRes = await request(app).delete(`/api/payments/${payment.id}`).set('Cookie', token);
    expect([200, 204]).toContain(voidRes.status);
    checkF_I('after payment void');
    expect(apSnapshot()).toEqual(apBefore);
  });

  // 8. Expense creation
  it('8. expense creation — invariants hold', async () => {
    const apBefore = apSnapshot();
    const expRes = await request(app).post('/api/expenses').set('Cookie', token)
      .set('Idempotency-Key', `patch-accountingInva-1-${Date.now()}-${Math.floor(Math.random() * 1e6)}`)
      .send({ expense_date: '2026-09-15', expense_category: 'Office Supplies', description: 'FI expense', amount: 50, payment_method: 'cash' });
    expect([200, 201]).toContain(expRes.status);
    checkF_I('after expense');
    expect(apSnapshot()).toEqual(apBefore);
  });

  // 9. Stock adjustment (physical count)
  it('9. stock adjustment — invariants hold', async () => {
    const apBefore = apSnapshot();
    const warehouseId = await whId();
    const itemId = await makeItem();
    uniqueSeed(itemId, warehouseId, 20, 10);

    const PhysicalCountModel = (await import('../models/PhysicalCount')).default;
    const countId = PhysicalCountModel.create({ warehouse_id: warehouseId }, 1, db);
    PhysicalCountModel.recordCount(countId, itemId, 15, 1, null, db);
    PhysicalCountModel.completeCount(countId, 1, db);
    checkF_I('after count completion');
    expect(apSnapshot()).toEqual(apBefore);

    const corrRes = await request(app).post(`/api/inventory/physical-counts/${countId}/correct`)
      .set('Cookie', token).send({ corrections: [{ item_id: itemId, counted_quantity: 18 }] });
    expect(corrRes.status).toBe(200);
    checkF_I('after stock adjustment');
    expect(apSnapshot()).toEqual(apBefore);
  });

  // 10. Customer credit (credit_offset on invoice)
  it('10. customer credit — invariants hold', async () => {
    apSnapshot();
    const customerId = await makeCustomer();
    const warehouseId = await whId();
    const itemId = await makeItem();
    uniqueSeed(itemId, warehouseId, 30, 10);

    const inv1Res = await request(app).post('/api/invoices')
      .set('Idempotency-Key', `patch-accountingInvari-16-${Date.now()}-${Math.floor(Math.random() * 1e6)}`)
      .set('Cookie', token)
      .send({
        invoice_no: `FI-INV-${itSeq}-S10-A`, customer_id: customerId, invoice_date: '2026-09-15',
        warehouse_id: warehouseId, items: [{ item_id: itemId, quantity: 5, unit_price: 20, warehouse_id: warehouseId }],
      });
    const inv1 = inv1Res.body?.data ?? inv1Res.body;
    expect([200, 201]).toContain(inv1Res.status);

    const payRes = await request(app).post('/api/payments')
      .set('Idempotency-Key', `patch-accountingInvari-17-${Date.now()}-${Math.floor(Math.random() * 1e6)}`)
      .set('Cookie', token)
      .send({ customer_id: customerId, payment_date: '2026-09-15', amount: 100, payment_method: 'cash',
              invoice_allocations: [{ invoice_id: inv1.id, amount: 100 }] });
    expect([200, 201]).toContain(payRes.status);

    const invItem = db.prepare('SELECT id FROM invoice_items WHERE invoice_id = ? ORDER BY id LIMIT 1')
      .get(inv1.id) as { id: number };
    const retRes = await request(app).post(`/api/invoices/${inv1.id}/return`)
      .set('Idempotency-Key', `patch-accountingInvari-18-${Date.now()}-${Math.floor(Math.random() * 1e6)}`)
      .set('Cookie', token)
      .send({ disposition: 'credit', items: [{ invoice_item_id: invItem.id, return_quantity: 3 }] });
    expect([200, 201]).toContain(retRes.status);
    checkF_I('credit return');

    const custRow = db.prepare(
      'SELECT current_balance, COALESCE(credit_balance, 0) as credit_balance FROM customers WHERE id = ?'
    ).get(customerId) as { current_balance: number; credit_balance: number };
    const availableCredit = custRow.credit_balance + Math.max(0, -custRow.current_balance);
    expect(availableCredit).toBeGreaterThan(0);

    itSeq += 1;
    const inv2Res = await request(app).post('/api/invoices')
      .set('Idempotency-Key', `patch-accountingInvari-19-${Date.now()}-${Math.floor(Math.random() * 1e6)}`)
      .set('Cookie', token)
      .send({
        invoice_no: `FI-INV-${itSeq}-S10-B`, customer_id: customerId, invoice_date: '2026-09-16',
        warehouse_id: warehouseId,
        items: [{ item_id: itemId, quantity: 3, unit_price: 20, warehouse_id: warehouseId }],
        credit_offset: availableCredit,
      });
    expect([200, 201]).toContain(inv2Res.status);
    checkF_I('credit offset applied to invoice');
  });

  // 11. Supplier payment (PO allocation)
  it('11. supplier payment — invariants hold', async () => {
    apSnapshot();
    const supplierId = await makeSupplier();
    const warehouseId = await whId();
    const itemId = await makeItem();

    const poRes = await request(app).post('/api/purchase-orders').set('Cookie', token)
      .send({ supplier_id: supplierId, po_date: '2026-09-15', items: [{ item_id: itemId, quantity: 10, unit_price: 25 }] });
    const po = poRes.body?.data ?? poRes.body;
    expect([200, 201]).toContain(poRes.status);
    await request(app).post(`/api/purchase-orders/${po.id}/status`)
      .set('Cookie', token).send({ status: 'Submitted' });

    const poItem = db.prepare('SELECT id FROM purchase_order_items WHERE po_id = ?').get(po.id) as { id: number };
    const recRes = await request(app).post(`/api/purchase-orders/${po.id}/receipts`)
      .set('Idempotency-Key', `patch-accountingInvari-20-${Date.now()}-${Math.floor(Math.random() * 1e6)}`)
      .set('Cookie', token)
      .send({ receipt_date: '2026-09-15', warehouse_id: warehouseId, items: [{ po_item_id: poItem.id, received_quantity: 10 }] });
    expect([200, 201]).toContain(recRes.status);
    checkF_I_core('after PO receipt');

    const payRes = await request(app).post('/api/payments')
      .set('Idempotency-Key', `patch-accountingInvari-21-${Date.now()}-${Math.floor(Math.random() * 1e6)}`)
      .set('Cookie', token)
      .send({ supplier_id: supplierId, payment_date: '2026-09-15', amount: 250, payment_method: 'cash',
              po_allocations: [{ po_id: po.id, amount: 250 }] });
    expect([200, 201]).toContain(payRes.status);
    checkF_I_core('after supplier payment');
  });

  // 12. Expense lifecycle: create → submit → cancel
  it('12. expense cancellation — invariants hold', async () => {
    const apBefore = apSnapshot();

    const createRes = await request(app).post('/api/expenses').set('Cookie', token)
      .set('Idempotency-Key', `patch-accountingInva-2-${Date.now()}-${Math.floor(Math.random() * 1e6)}`)
      .send({ expense_date: '2026-09-15', expense_category: 'Office Supplies', description: 'FI expense cancel test', amount: 75, payment_method: 'cash' });
    expect([200, 201]).toContain(createRes.status);
    const expense = createRes.body?.data ?? createRes.body;
    checkF_I_core('after expense creation');

    const submitRes = await request(app).put(`/api/expenses/${expense.id}`).set('Cookie', token)
      .send({ status: 'Recorded' });
    expect(submitRes.status).toBe(200);
    checkF_I_core('after expense submit');

    const cancelRes = await request(app).put(`/api/expenses/${expense.id}`).set('Cookie', token)
      .send({ status: 'Cancelled' });
    expect(cancelRes.status).toBe(200);
    checkF_I_core('after expense cancel');
    expect(apSnapshot()).toEqual(apBefore);
  });

  // 13. Purchase return: create → void. This is the guard for the second
  // instance of the item-1 pattern. The purchase-return path records an
  // ADJUSTMENT movement (whose financial leg credits 1200) AND calls
  // postPurchaseReturnEntry (which credits 1200 again) in the same
  // transaction, so 1200 is credited twice for one return. The adjustment leg
  // is the redundant one — see docs/known-issues.md item 4.
  //
  // standard_cost is set away from the layer cost on purpose. With
  // standard_cost = 0 the adjustment leg is dormant and this assertion would
  // pass without the suppression. The void leg is checked too because
  // voidReturn reverses postPurchaseReturnEntry and records its own movement:
  // suppressing only the create side would leave the void double-posting.
  it('13. purchase return — create and void leave GL inventory equal to batch value', async () => {
    const supplierId = await makeSupplier();
    const warehouseId = await whId();
    const itemId = await makeItem();

    // Acquire through the real purchase path so the inventory GL exists;
    // a direct batch insert would make the invariant unmeasurable.
    const buyRes = await request(app).post('/api/purchases').set('Cookie', token)
      .set('Idempotency-Key', `patch-accountingInva-3-${Date.now()}-${Math.floor(Math.random() * 1e6)}`)
      .send({
        item_id: itemId, warehouse_id: warehouseId, quantity: 10, unit_cost: 50,
        purchase_date: '2026-09-15', supplier_id: supplierId,
      });
    expect([200, 201]).toContain(buyRes.status);
    checkF_I('after direct purchase for return');

    db.prepare('UPDATE items SET standard_cost = ? WHERE id = ?').run(400, itemId);
    const purchaseId = (db.prepare(
      'SELECT id FROM purchases WHERE item_id = ? ORDER BY id DESC LIMIT 1'
    ).get(itemId) as { id: number }).id;

    const PurchaseReturnModel = (await import('../models/PurchaseReturn')).default;
    const created = PurchaseReturnModel.create(
      {
        return_date: '2026-09-15', source_type: 'PURCHASE', source_id: purchaseId,
        warehouse_id: warehouseId, reason: 'Damaged',
        items: [{ source_item_id: purchaseId, quantity: 3 }],
      }, 1, db,
      { 'idempotency-key': `pr-invariants-${Date.now()}-${Math.floor(Math.random() * 1e6)}` },
    );
    expect(created.status).toBe('POSTED');
    checkF_I('after purchase return');

    // Exactly one inventory credit for THIS return. Scoped to the return's own
    // movement rather than by date or by an unscoped aggregate: scenarios 1-12
    // share this database and post their own entries, so an unscoped query
    // passes in isolation and fails in file context.
    const credits = db.prepare(`
      SELECT je.id, je.reference_type, SUM(jl.credit) AS cr
      FROM stock_movements sm
      JOIN journal_entries je ON je.id = sm.journal_entry_id
      JOIN journal_lines jl ON jl.journal_entry_id = je.id
      JOIN chart_of_accounts a ON a.id = jl.account_id
      WHERE sm.purchase_return_id = ? AND je.voided = 0 AND jl.voided = 0 AND a.code = '1200'
      GROUP BY je.id
      HAVING cr > 0
    `).all(created.id) as Array<{ id: number; reference_type: string; cr: number }>;
    expect(credits).toEqual([]);

    // The authoritative posting is keyed to the return document, at layer cost.
    const authoritative = db.prepare(`
      SELECT je.id, SUM(jl.credit) AS cr
      FROM journal_entries je
      JOIN journal_lines jl ON jl.journal_entry_id = je.id
      JOIN chart_of_accounts a ON a.id = jl.account_id
      WHERE je.voided = 0 AND jl.voided = 0 AND a.code = '1200'
        AND je.reference_type = 'PURCHASE_RETURN' AND je.reference_id = ?
      GROUP BY je.id
    `).all(created.id) as Array<{ id: number; cr: number }>;
    expect(authoritative).toHaveLength(1);
    expect(Number(authoritative[0].cr)).toBeCloseTo(150, 2);

    const voided = PurchaseReturnModel.voidReturn(created.id, 1, 'Guard test void', db);
    expect(voided.status).toBe('VOIDED');
    checkF_I('after purchase return void');
  });
});

describe('cashImbalances detects planted GL-only drift', () => {
  it('flags a balanced journal pair moving cash outside business flows, then clears on cleanup', () => {
    expect(cashImbalances()).toEqual([]);

    const cash = AccountingService.getAccountByCode(db, '1000');
    const capital = AccountingService.getAccountByCode(db, '3200');
    if (!cash || !capital) throw new Error('Chart of accounts is missing 1000 or 3200');

    const planted = AccountingService.postEntry(db, {
      entry_date: '2026-09-01',
      description: 'Planted GL-only cash drift (test)',
      reference_type: 'TEST_DRIFT',
      reference_id: null,
      lines: [
        { account_id: cash.id, debit: 7.77, description: 'planted cash drift' },
        { account_id: capital.id, credit: 7.77, description: 'planted cash drift' },
      ],
    });

    try {
      const violations = cashImbalances();
      expect(violations).toHaveLength(1);
      expect(violations[0].account).toBe('1000');
      expect(violations[0].diff).toBeCloseTo(7.77, 2);
      expect(violations[0].actual).toBeCloseTo((violations[0].expected ?? 0) + 7.77, 2);
      expect(planted.total_debit).toBeCloseTo(7.77, 2);
    } finally {
      db.prepare(`DELETE FROM journal_lines WHERE reference_type = 'TEST_DRIFT'`).run();
      db.prepare(`DELETE FROM journal_entries WHERE reference_type = 'TEST_DRIFT'`).run();
    }

    expect(cashImbalances()).toEqual([]);
  });
});

// A master assertion that cannot fail is not a gate. This proves
// expectAllInvariantsHold actually reaches invariant H, by planting drift that
// ONLY H can see: the entry is internally balanced and creates no stock
// movement, so A, E and the subledger invariants are untouched.
//
// The plant is Dr capital / Cr 1200 — GL inventory moves with no batch moving,
// which is exactly the class of divergence the purchase-return double-post
// produced. See docs/known-issues.md item 4.
describe('expectAllInvariantsHold reaches invariant H', () => {
  const REFERENCE = 'TEST_INVENTORY_DRIFT';

  function plant(): void {
    const capital = AccountingService.getAccountByCode(db, '3200');
    const inventory = AccountingService.getAccountByCode(db, '1200');
    if (!capital || !inventory) throw new Error('Chart of accounts is missing 3200 or 1200');
    AccountingService.postEntry(db, {
      entry_date: '2026-09-01',
      description: 'Planted GL-only inventory drift (test)',
      reference_type: REFERENCE,
      reference_id: null,
      lines: [
        { account_id: capital.id, debit: 7.77, description: 'planted inventory drift' },
        { account_id: inventory.id, credit: 7.77, description: 'planted inventory drift' },
      ],
    });
  }

  function clearPlant(): void {
    db.prepare('DELETE FROM journal_lines WHERE reference_type = ?').run(REFERENCE);
    db.prepare('DELETE FROM journal_entries WHERE reference_type = ?').run(REFERENCE);
  }

  it('fails on a planted inventory violation while the other invariants still pass', () => {
    // Clean state passes the complete master assertion.
    expectAllInvariantsHold('before plant');

    plant();
    try {
      // The collector and the master agree on what is wrong.
      const violations = inventoryImbalances();
      expect(violations).toHaveLength(1);
      expect(violations[0].account).toBe('1200');
      // The plant credits GL 1200 by 7.77 and moves no batch, so operational
      // value is unchanged and GL sits exactly 7.77 below it. Asserted as a
      // relation rather than a literal because GL 1200 carries whatever the
      // earlier lifecycle scenarios accumulated — the sign of `diff` depends
      // on that balance, the size of the gap does not. The precondition is
      // asserted, not assumed: if GL were below 7.77 the abs() in
      // inventoryImbalances would fold the sign and this would not hold.
      expect(violations[0].expected ?? 0).toBeGreaterThanOrEqual(7.77);
      expect(violations[0].actual).toBeCloseTo((violations[0].expected ?? 0) - 7.77, 2);
      expect(violations[0].diff).toBeCloseTo(-7.77, 2);

      // The master reaches it.
      expect(() => expectAllInvariantsHold('planted inventory drift')).toThrow(/1200/);

      // And it fails for H's reason only: the entry is balanced and no stock
      // moved, so every other invariant is unaffected. If A were the cause,
      // this assertion would not hold.
      const gl = glImbalances();
      expect(gl.groups).toEqual([]);
      expect(gl.totalDiff).toBeCloseTo(0, 2);
      expect(arImbalances()).toEqual([]);
      expect(apImbalances()).toEqual([]);
      expect(stockImbalances()).toEqual([]);
      expect(cashImbalances()).toEqual([]);
    } finally {
      clearPlant();
    }

    expectAllInvariantsHold('after cleanup');
  });
});

describe("invariant H's legacyVal term is load-bearing", () => {
  const REFERENCE = 'TEST_LEGACY_VAL';
  const QTY = 10;
  const UNIT_COST = 250;
  const LEGACY_VALUE = QTY * UNIT_COST;

  function gl1200(): number {
    const r = db.prepare(`
      SELECT COALESCE(SUM(jl.debit) - SUM(jl.credit), 0) AS b
      FROM journal_lines jl
      JOIN chart_of_accounts a ON a.id = jl.account_id
      WHERE a.code = '1200' AND jl.voided = 0
    `).get() as { b: number };
    return Number(r.b);
  }

  function batchValue(): number {
    const r = db.prepare(
      'SELECT COALESCE(SUM(quantity_remaining * unit_cost), 0) AS v FROM stock_batches WHERE quantity_remaining > 0'
    ).get() as { v: number };
    return Number(r.v);
  }

  it('reconciles unbatched stock only because legacyVal supplies its value', async () => {
    const itemId = await createItemWithStock(0);

    const inventory = AccountingService.getAccountByCode(db, '1200');
    const capital = AccountingService.getAccountByCode(db, '3200');
    if (!inventory || !capital) throw new Error('Chart of accounts is missing 1200 or 3200');

    const glBefore = gl1200();
    const batchBefore = batchValue();
    expectAllInvariantsHold('before legacyVal plant');

    AccountingService.postEntry(db, {
      entry_date: '2026-09-01',
      description: 'Unbatched legacy stock (test)',
      reference_type: REFERENCE,
      reference_id: null,
      lines: [
        { account_id: inventory.id, debit: LEGACY_VALUE, description: 'legacy stock on hand' },
        { account_id: capital.id, credit: LEGACY_VALUE, description: 'legacy stock funded' },
      ],
    });
    // current_stock with NO batch and NO stock_balances row: the shape
    // legacyVal exists for. E reads stock_balances, so it cannot see this.
    db.prepare('UPDATE items SET current_stock = ?, standard_cost = ? WHERE id = ?').run(QTY, UNIT_COST, itemId);

    try {
      // Non-vacuity: GL carries the 2500 and no batch does, so legacyVal is the
      // only term that can reconcile it. Were a cost layer ever added,
      // batchValue would move and this assertion would fail rather than the
      // test quietly stop testing anything.
      expect(gl1200() - glBefore).toBeCloseTo(LEGACY_VALUE, 2);
      expect(batchValue()).toBeCloseTo(batchBefore, 2);

      // H holds, and the master holds, only via that term.
      expect(inventoryImbalances()).toEqual([]);
      expect(() => expectAllInvariantsHold('legacyVal plant')).not.toThrow();

      // Nothing else moved: the entry is balanced and touches no ledger,
      // receivable, payable, cash or batch.
      const gl = glImbalances();
      expect(gl.groups).toEqual([]);
      expect(gl.totalDiff).toBeCloseTo(0, 2);
      expect(customerArImbalances()).toEqual([]);
      expect(supplierApImbalances()).toEqual([]);
      expect(stockImbalances()).toEqual([]);
      expect(arImbalances()).toEqual([]);
      expect(apImbalances()).toEqual([]);
      expect(cashImbalances()).toEqual([]);
    } finally {
      db.prepare('UPDATE items SET current_stock = 0, standard_cost = 0 WHERE id = ?').run(itemId);
      db.prepare('DELETE FROM journal_lines WHERE reference_type = ?').run(REFERENCE);
      db.prepare('DELETE FROM journal_entries WHERE reference_type = ?').run(REFERENCE);
    }

    expectAllInvariantsHold('after legacyVal cleanup');
  });
});

// Same contract for F. Without this, `arImbalances` could sit in the master
// unexercised and a future edit could drop it silently — which is exactly how
// invariant H went unasserted for so long.
// The pre-existing "cashImbalances detects planted GL-only drift" test calls
// the COLLECTOR directly, so it still passes if the master's cashImbalances()
// call is deleted. This one asserts through the master, which is the only
// thing that proves the master reaches I.
describe('expectAllInvariantsHold reaches invariant I', () => {
  const REFERENCE = 'TEST_CASH_DRIFT_VIA_MASTER';

  it('fails on a planted cash drift while the other invariants still pass', () => {
    expectAllInvariantsHold('before plant');

    // Moves the cash account with no matching business row, so the GL side of
    // I moves and the operational side does not. Balanced against equity, so
    // invariant A still passes and no receivable, payable or stock is touched.
    const cash = AccountingService.getAccountByCode(db, '1000');
    const capital = AccountingService.getAccountByCode(db, '3200');
    if (!cash || !capital) throw new Error('Chart of accounts is missing 1000 or 3200');
    AccountingService.postEntry(db, {
      entry_date: '2026-09-01',
      description: 'Planted GL-only cash drift via master (test)',
      reference_type: REFERENCE,
      reference_id: null,
      lines: [
        { account_id: cash.id, debit: 7.77, description: 'planted cash drift' },
        { account_id: capital.id, credit: 7.77, description: 'planted cash drift' },
      ],
    });

    try {
      // 1. the collector detects it directly
      const violations = cashImbalances();
      expect(violations.length).toBeGreaterThan(0);
      expect(violations.some(v => v.account === '1000')).toBe(true);

      // 2. and the master fails because of I
      expect(() => expectAllInvariantsHold('planted cash drift')).toThrow(/1000|GL Cash/);

      // 3. failing for I's reason only
      const gl = glImbalances();
      expect(gl.groups).toEqual([]);
      expect(gl.totalDiff).toBeCloseTo(0, 2);
      expect(customerArImbalances()).toEqual([]);
      expect(supplierApImbalances()).toEqual([]);
      expect(arImbalances()).toEqual([]);
      expect(apImbalances()).toEqual([]);
      expect(stockImbalances()).toEqual([]);
      expect(inventoryImbalances()).toEqual([]);
    } finally {
      db.prepare('DELETE FROM journal_lines WHERE reference_type = ?').run(REFERENCE);
      db.prepare('DELETE FROM journal_entries WHERE reference_type = ?').run(REFERENCE);
    }

    expectAllInvariantsHold('after cash cleanup');
  });
});

describe('expectAllInvariantsHold reaches invariant G', () => {
  const REFERENCE = 'TEST_AP_DRIFT';

  it('fails on a planted AP drift while the other invariants still pass', () => {
    expectAllInvariantsHold('before plant');

    // Debits 2000 with no matching supplier_ledger row, so GL AP moves and the
    // supplier position does not. The entry is internally balanced, so
    // invariant A still passes and no cash, receivable or stock is touched.
    const capital = AccountingService.getAccountByCode(db, '3200');
    const ap = AccountingService.getAccountByCode(db, '2000');
    if (!capital || !ap) throw new Error('Chart of accounts is missing 3200 or 2000');
    AccountingService.postEntry(db, {
      entry_date: '2026-09-01',
      description: 'Planted GL-only AP drift (test)',
      reference_type: REFERENCE,
      reference_id: null,
      lines: [
        { account_id: ap.id, debit: 7.77, description: 'planted AP drift' },
        { account_id: capital.id, credit: 7.77, description: 'planted AP drift' },
      ],
    });

    try {
      const violations = apImbalances();
      expect(violations).toHaveLength(1);
      expect(violations[0].account).toBe('2000');
      expect(violations[0].diff).not.toBe(0);

      // The master reaches it.
      expect(() => expectAllInvariantsHold('planted AP drift')).toThrow(/2000/);

      // And it fails for G's reason only: the entry is balanced and touches
      // neither cash, receivables nor stock.
      const gl = glImbalances();
      expect(gl.groups).toEqual([]);
      expect(gl.totalDiff).toBeCloseTo(0, 2);
      expect(arImbalances()).toEqual([]);
      expect(customerArImbalances()).toEqual([]);
      expect(supplierApImbalances()).toEqual([]);
      expect(stockImbalances()).toEqual([]);
      expect(inventoryImbalances()).toEqual([]);
      expect(cashImbalances()).toEqual([]);
    } finally {
      db.prepare('DELETE FROM journal_lines WHERE reference_type = ?').run(REFERENCE);
      db.prepare('DELETE FROM journal_entries WHERE reference_type = ?').run(REFERENCE);
    }

    expectAllInvariantsHold('after AP cleanup');
  });
});

describe('expectAllInvariantsHold reaches invariant F', () => {
  const REFERENCE = 'TEST_AR_DRIFT';

  it('fails on a planted AR drift while the other invariants still pass', () => {
    expectAllInvariantsHold('before plant');

    // Credits 1100 with no matching customer_ledger row, so GL AR moves and the
    // subledger does not. The entry is internally balanced, so invariant A
    // still passes and no stock, cash or payable is touched.
    const capital = AccountingService.getAccountByCode(db, '3200');
    const ar = AccountingService.getAccountByCode(db, '1100');
    if (!capital || !ar) throw new Error('Chart of accounts is missing 3200 or 1100');
    AccountingService.postEntry(db, {
      entry_date: '2026-09-01',
      description: 'Planted GL-only AR drift (test)',
      reference_type: REFERENCE,
      reference_id: null,
      lines: [
        { account_id: capital.id, debit: 7.77, description: 'planted AR drift' },
        { account_id: ar.id, credit: 7.77, description: 'planted AR drift' },
      ],
    });

    try {
      const violations = arImbalances();
      expect(violations).toHaveLength(1);
      expect(violations[0].account).toBe('1100');
      expect(violations[0].diff).not.toBe(0);

      // The master reaches it.
      expect(() => expectAllInvariantsHold('planted AR drift')).toThrow(/1100/);

      // And it fails for F's reason only: the entry is balanced and touches
      // neither stock, cash nor payables.
      const gl = glImbalances();
      expect(gl.groups).toEqual([]);
      expect(gl.totalDiff).toBeCloseTo(0, 2);
      expect(customerArImbalances()).toEqual([]);
      expect(apImbalances()).toEqual([]);
      expect(stockImbalances()).toEqual([]);
      expect(inventoryImbalances()).toEqual([]);
      expect(cashImbalances()).toEqual([]);
    } finally {
      db.prepare('DELETE FROM journal_lines WHERE reference_type = ?').run(REFERENCE);
      db.prepare('DELETE FROM journal_entries WHERE reference_type = ?').run(REFERENCE);
    }

    expectAllInvariantsHold('after AR cleanup');
  });
});

// ---------------------------------------------------------------------
// Invariant E — symmetric key-space reconciliation
// ---------------------------------------------------------------------

/**
 * E compares stock_balances.quantity against SUM(stock_batches
 * .quantity_remaining) per (item_id, warehouse_id). The reconciliation must
 * span the UNION of both key spaces: an INNER JOIN silently drops a
 * (item, warehouse) that exists on only one side.
 *
 * These four cases pin all three outcomes the equation must distinguish —
 * matched, one-sided-both-ways, and a plain matched-key mismatch — plus the
 * anti-vacuity guard below proving the master actually reaches E.
 *
 * Items are created with current_stock 0 and the rows are planted directly,
 * so the ONLY thing the other eight invariants can object to is a planted
 * stock row. That keeps these tests proving E's own detection rather than
 * accidentally leaning on H's legacyVal term.
 */

function plantBalance(itemId: number, warehouseId: number, qty: number): void {
  db.prepare('INSERT INTO stock_balances (item_id, warehouse_id, quantity_physical) VALUES (?, ?, ?)').run(itemId, warehouseId, qty);
}

function plantBatch(itemId: number, warehouseId: number, qty: number, unitCost: number): void {
  seq += 1;
  const inserted = db.prepare(`
    INSERT INTO stock_batches (
      batch_no, item_id, source_type, source_id,
      quantity_original, quantity_remaining, unit_cost, received_date
    ) VALUES ('INV-E-SEED-' || ?, ?, 'OPENING', 0, ?, ?, ?, '2026-09-01')
  `).run(seq, itemId, qty, qty, unitCost);
  // D31: a batch's warehouse lives on its bins now. Seed the DEFAULT bin the
  // add path writes, or the batch is invisible to every per-warehouse query.
  StockMovementModel.syncBatchStockByLocationForNewBatch(
    Number(inserted.lastInsertRowid), warehouseId, qty, db);
}

function purgePlantedStock(itemId: number): void {
  // BUG-013: every batch now carries a location row, and the FK is the safety
  // net that stops an orphaned row. Remove the child rows first.
  db.prepare('DELETE FROM batch_stock_by_location WHERE batch_id IN (SELECT id FROM stock_batches WHERE item_id = ?)').run(itemId);
  db.prepare('DELETE FROM stock_batches WHERE item_id = ?').run(itemId);
  db.prepare('DELETE FROM stock_balances WHERE item_id = ?').run(itemId);
}

describe('Invariant E reconciles the union of both key spaces', () => {
  let warehouseId: number;

  beforeAll(async () => {
    warehouseId = await getFirstWarehouseId();
  });

  it('A. matched balance and batches report no violation', async () => {
    const itemId = await createItemWithStock(0);
    try {
      plantBalance(itemId, warehouseId, 10);
      plantBatch(itemId, warehouseId, 10, 2);
      expect(stockImbalances()).toEqual([]);
    } finally {
      purgePlantedStock(itemId);
    }
  });

  it('B. a balance with no batch row is reported', async () => {
    // The historical unbatched-stock shape, as found in the dev database:
    // on-hand quantity with no covering cost layer.
    const itemId = await createItemWithStock(0);
    try {
      plantBalance(itemId, warehouseId, 47);

      const violations = stockImbalances();
      expect(violations).toHaveLength(1);
      expect(violations[0].label).toBe(`${itemId}/${warehouseId}`);
      expect(violations[0].diff).toBeCloseTo(47, 3);
    } finally {
      purgePlantedStock(itemId);
    }
  });

  it('C. a batch with no balance row is reported', async () => {
    // The opposite direction: cost layers claim stock the balance row denies.
    const itemId = await createItemWithStock(0);
    try {
      plantBatch(itemId, warehouseId, 5, 2);

      const violations = stockImbalances();
      expect(violations).toHaveLength(1);
      expect(violations[0].label).toBe(`${itemId}/${warehouseId}`);
      expect(violations[0].diff).toBeCloseTo(-5, 3);
    } finally {
      purgePlantedStock(itemId);
    }
  });

  it('reports a plain quantity mismatch between matched rows', async () => {
    const itemId = await createItemWithStock(0);
    try {
      plantBalance(itemId, warehouseId, 10);
      plantBatch(itemId, warehouseId, 7, 2);

      const violations = stockImbalances();
      expect(violations).toHaveLength(1);
      expect(violations[0].label).toBe(`${itemId}/${warehouseId}`);
      expect(violations[0].diff).toBeCloseTo(3, 3);
    } finally {
      purgePlantedStock(itemId);
    }
  });

  it('sums several batches before comparing, per item and warehouse', async () => {
    // Preserves the pre-existing aggregation semantics: E compares the SUM of
    // quantity_remaining, not individual batch rows.
    const itemId = await createItemWithStock(0);
    try {
      plantBatch(itemId, warehouseId, 4, 2);
      plantBatch(itemId, warehouseId, 6, 2);
      plantBalance(itemId, warehouseId, 10);
      expect(stockImbalances()).toEqual([]);
    } finally {
      purgePlantedStock(itemId);
    }
  });

  it('keeps the existing 0.005 tolerance', async () => {
    const withinTolerance = await createItemWithStock(0);
    const beyondTolerance = await createItemWithStock(0);
    try {
      plantBalance(withinTolerance, warehouseId, 10);
      plantBatch(withinTolerance, warehouseId, 9.999, 2);
      expect(stockImbalances()).toEqual([]);

      plantBalance(beyondTolerance, warehouseId, 9.99);
      plantBatch(beyondTolerance, warehouseId, 10, 2);
      expect(stockImbalances()).toHaveLength(1);
    } finally {
      purgePlantedStock(withinTolerance);
      purgePlantedStock(beyondTolerance);
    }
  });
});

describe('expectAllInvariantsHold reaches invariant E', () => {
  it('fails on a planted unbatched balance while the other invariants still pass', async () => {
    const warehouseId = await getFirstWarehouseId();
    const itemId = await createItemWithStock(0);

    expectAllInvariantsHold('before plant');

    try {
      // On-hand stock with no covering batch. The item's current_stock stays
      // 0, so H's legacyVal term cannot see this either — which is the point:
      // E alone has to catch it, and the master has to reach E for it.
      plantBalance(itemId, warehouseId, 47);

      // 1. The collector detects it.
      const violations = stockImbalances();
      expect(violations).toHaveLength(1);
      expect(violations[0].label).toBe(`${itemId}/${warehouseId}`);
      expect(violations[0].diff).toBeCloseTo(47, 3);

      // 2. The master reaches it. Deleting only E's line from
      //    expectAllInvariantsHold would leave the master green and fail
      //    this assertion — that is the anti-vacuity property.
      expect(() => expectAllInvariantsHold('planted unbatched balance')).toThrow();

      // 3. And it fails for E's reason only: no journal, ledger, cash or
      //    inventory-value term is touched.
      const gl = glImbalances();
      expect(gl.groups).toEqual([]);
      expect(gl.totalDiff).toBeCloseTo(0, 2);
      expect(customerArImbalances()).toEqual([]);
      expect(supplierApImbalances()).toEqual([]);
      expect(arImbalances()).toEqual([]);
      expect(apImbalances()).toEqual([]);
      expect(inventoryImbalances()).toEqual([]);
      expect(cashImbalances()).toEqual([]);
    } finally {
      purgePlantedStock(itemId);
    }

    expectAllInvariantsHold('after unbatched-balance cleanup');
  });
});

// ---------------------------------------------------------------------
// Batch reconciliation overage: the money leg must keep A and E true.
//
// A count that finds MORE than the recorded bin quantity still changes the
// balance-sheet inventory value, so it needs a balancing journal entry.
// Before the fix the overage posted NO entry: stock_balances rose, the batch
// value rose, but GL 1200 (Inventory) did not — Invariant E diverged by
// exactly the overage value. This asserts both directions of the route.
// ---------------------------------------------------------------------
describe('batch reconciliation keeps the invariants', () => {
  it('a count OVERAGE posts Dr inventory_asset / Cr inventory_correction and holds A + E', async () => {
    const warehouseId = await getFirstWarehouseId();
    const itemId = await createItemWithStock(0);
    const unitCost = 5;
    const originalQty = 10;          // the batch was created with 10
    const remainingQty = 4;          // the recorded remaining amount is 4
    const countedQty = 10;           // a count finds 10: +6 over the recorded 4
    const overageValue = (countedQty - remainingQty) * unitCost;

    const batch = db.prepare(`
      INSERT INTO stock_batches (
        batch_no, item_id, source_type, source_id,
        quantity_original, quantity_remaining, unit_cost, received_date
      ) VALUES (?, ?, 'OPENING', 0, ?, ?, ?, '2026-09-01')
    `).run(`INV-RECON-${Date.now()}-${seq++}`, itemId, originalQty, remainingQty, unitCost);
    const batchId = Number(batch.lastInsertRowid);
    db.prepare(`INSERT INTO stock_balances (item_id, warehouse_id, quantity_physical) VALUES (?, ?, ?)`)
      .run(itemId, warehouseId, remainingQty);
    StockMovementModel.syncBatchStockByLocationForNewBatch(batchId, warehouseId, remainingQty, db);
    postOpeningInventoryGL(remainingQty * unitCost, `recon item ${itemId}`);

    expectAllInvariantsHold('recon baseline');

    const res = await request(app)
      .post('/api/inventory/batch-reconciliation/correct')
      .set('Cookie', token)
      .send({
        batch_id: batchId,
        location_id: warehouseId,
        new_quantity_physical: countedQty,
        reason: 'count found more than recorded',
      });
    expect([200, 201]).toContain(res.status);

    // The exact GL pair the overage must produce.
    const entry = db.prepare(`
      SELECT jl.debit, jl.credit, coa.code AS account_code
      FROM journal_lines jl
      JOIN chart_of_accounts coa ON coa.id = jl.account_id
      WHERE jl.journal_entry_id = ?
      ORDER BY jl.id
    `).all(Number(res.body.journal_entry_id)) as Array<{ debit: number; credit: number; account_code: string }>;

    const debitLine = entry.find((l) => l.debit > 0);
    const creditLine = entry.find((l) => l.credit > 0);
    if (!debitLine || !creditLine) throw new Error('overage must post one debit and one credit');
    expect(debitLine!.account_code).toBe('1200');          // inventory_asset
    expect(creditLine!.account_code).toBe('7100');         // inventory_correction
    expect(debitLine!.debit).toBeCloseTo(overageValue, 2);
    expect(creditLine!.credit).toBeCloseTo(overageValue, 2);

    // Every invariant, including E (GL inventory == batch value).
    expectAllInvariantsHold('after overage reconciliation');
    const gl = glImbalances();
    expect(gl.groups).toEqual([]);
    expect(gl.totalDiff).toBeCloseTo(0, 2);
  });

  it('a count SHORTAGE still posts the loss leg and holds A + E', async () => {
    const warehouseId = await getFirstWarehouseId();
    const itemId = await createItemWithStock(0);
    const unitCost = 5;
    const originalQty = 10;
    const countedQty = 4;            // -6
    const lossValue = (originalQty - countedQty) * unitCost;

    const batch = db.prepare(`
      INSERT INTO stock_batches (
        batch_no, item_id, source_type, source_id,
        quantity_original, quantity_remaining, unit_cost, received_date
      ) VALUES (?, ?, 'OPENING', 0, ?, ?, ?, '2026-09-01')
    `).run(`INV-RECON-${Date.now()}-${seq++}`, itemId, originalQty, originalQty, unitCost);
    const batchId = Number(batch.lastInsertRowid);
    db.prepare(`INSERT INTO stock_balances (item_id, warehouse_id, quantity_physical) VALUES (?, ?, ?)`)
      .run(itemId, warehouseId, originalQty);
    StockMovementModel.syncBatchStockByLocationForNewBatch(batchId, warehouseId, originalQty, db);
    postOpeningInventoryGL(originalQty * unitCost, `recon item ${itemId}`);

    expectAllInvariantsHold('recon baseline');

    const res = await request(app)
      .post('/api/inventory/batch-reconciliation/correct')
      .set('Cookie', token)
      .send({
        batch_id: batchId,
        location_id: warehouseId,
        new_quantity_physical: countedQty,
        reason: 'count found less than recorded',
      });
    expect([200, 201]).toContain(res.status);

    const entry = db.prepare(`
      SELECT jl.debit, jl.credit, coa.code AS account_code
      FROM journal_lines jl
      JOIN chart_of_accounts coa ON coa.id = jl.account_id
      WHERE jl.journal_entry_id = ?
      ORDER BY jl.id
    `).all(Number(res.body.journal_entry_id)) as Array<{ debit: number; credit: number; account_code: string }>;

    const debitLine = entry.find((l) => l.debit > 0);
    const creditLine = entry.find((l) => l.credit > 0);
    if (!debitLine || !creditLine) throw new Error('shortage must post one debit and one credit');
    expect(creditLine!.account_code).toBe('1200');         // inventory_asset
    expect(debitLine!.debit).toBeCloseTo(lossValue, 2);
    expect(creditLine!.credit).toBeCloseTo(lossValue, 2);

    expectAllInvariantsHold('after shortage reconciliation');
  });
});
