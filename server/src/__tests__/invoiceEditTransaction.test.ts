/**
 * Characterization tests for the invoice edit transaction (#53).
 *
 * The edit route runs one long transaction: it rewrites the invoice row,
 * deletes and records payments, reverses stock, writes new lines, re-posts the
 * GL and rebuilds the customer balance. Before the #53 split, a failure LATE
 * in the transaction had no test of its own: it must undo the writes that ran
 * before it — the invoice row update, the payment deletion and the stock
 * reversal. A split that moves one step outside the transaction breaks this.
 *
 * While writing a second test I found that an edit does NOT move the customer
 * ledger, so AR drifts from the invoice total. That is a separate defect,
 * tracked in #56; this file must not lock in the wrong behaviour.
 */
import { beforeAll, describe, expect, it } from '@jest/globals';
import request from 'supertest';
import app from '../app';
import db from '../config/database';
import {
  createCustomer, createItem, getAuthCookie, nextIdemKey, purchaseStock,
} from './helpers/invoiceReturnSpec';

const AS_OF = '2026-10-15';
const DUE = '2026-10-15';

let cookie = '';
let warehouseId = 0;

beforeAll(async () => {
  cookie = await getAuthCookie();
  warehouseId = (db.prepare('SELECT id FROM warehouses ORDER BY id LIMIT 1').get() as { id: number }).id;
});

function physicalTotal(itemId: number): number {
  const row = db.prepare(`
    SELECT COALESCE(SUM(bsl.quantity_physical), 0) AS total
    FROM batch_stock_by_location bsl
    JOIN stock_batches sb ON sb.id = bsl.batch_id
    WHERE sb.item_id = ?
  `).get(itemId) as { total: number };
  return Number(row.total);
}

/** Every table the edit touches, read back in a stable order. */
function editSnapshot(invoiceId: number, customerId: number) {
  return {
    invoice: db.prepare(
      `SELECT invoice_no, customer_id, invoice_date, due_date, status,
              total_amount, paid_amount, balance_amount, returned_amount
       FROM invoices WHERE id = ?`,
    ).get(invoiceId),
    items: db.prepare(
      'SELECT id, item_id, quantity, unit_price, reservation_id FROM invoice_items WHERE invoice_id = ? ORDER BY id',
    ).all(invoiceId),
    payments: db.prepare(
      `SELECT p.id, p.payment_no, p.amount, p.payment_method
       FROM payments p
       JOIN payment_allocations pa ON pa.payment_id = p.id
       WHERE pa.invoice_id = ? ORDER BY p.id`,
    ).all(invoiceId),
    ledger: db.prepare(
      `SELECT id, reference_no, debit, credit, transaction_date
       FROM customer_ledger WHERE customer_id = ? ORDER BY id`,
    ).all(customerId),
    journal: db.prepare(
      `SELECT id, account_id, debit, credit, reference_type, reference_id, voided, line_date
       FROM journal_lines ORDER BY id`,
    ).all(),
    batchStock: db.prepare(
      'SELECT batch_id, location_id, quantity_physical, quantity_reserved FROM batch_stock_by_location ORDER BY batch_id, location_id',
    ).all(),
    movements: db.prepare(
      'SELECT id, item_id, movement_type, quantity, reference_doctype, reference_docno FROM stock_movements ORDER BY id',
    ).all(),
  };
}

async function newCustomer(name: string): Promise<number> {
  return createCustomer(`${name} ${Date.now()}-${Math.floor(Math.random() * 1e6)}`, cookie);
}

async function createInvoiceWithPayment(
  customerId: number, itemId: number, quantity: number, unitPrice: number, payAmount: number,
) {
  const res = await request(app)
    .post('/api/invoices')
    .set('Cookie', cookie)
    .set('Idempotency-Key', nextIdemKey('edit-transaction-create'))
    .send({
      customer_id: customerId,
      invoice_date: AS_OF,
      due_date: DUE,
      items: [{ item_id: itemId, quantity, unit_price: unitPrice, tax_rate: 0 }],
      warehouse_id: warehouseId,
      record_payment: payAmount > 0,
      payment: payAmount > 0
        ? { payment_date: AS_OF, amount: payAmount, payment_method: 'Cash' }
        : undefined,
    });
  expect(res.status).toBe(201);
  return res.body as { id: number; invoice_no: string };
}

function lineOf(invoiceId: number) {
  return db.prepare(
    'SELECT id, reservation_id FROM invoice_items WHERE invoice_id = ? ORDER BY id LIMIT 1',
  ).get(invoiceId) as { id: number; reservation_id: number | null };
}

function paymentIdOf(invoiceId: number): number {
  const row = db.prepare(
    `SELECT p.id FROM payments p
     JOIN payment_allocations pa ON pa.payment_id = p.id
     WHERE pa.invoice_id = ? ORDER BY p.id LIMIT 1`,
  ).get(invoiceId) as { id: number };
  return row.id;
}

describe('invoice edit transaction (#53 characterization)', () => {
  it('reposts only the invoice ledger row when the invoice total changes', async () => {
    const customerId = await newCustomer('Edit-Ledger Customer');
    const item = await createItem(`Edit-Ledger ${Date.now()}`, cookie);
    await purchaseStock(item, warehouseId, 10, 10, cookie, '2026-10-01');
    const invoice = await createInvoiceWithPayment(customerId, item, 3, 20, 20);
    const line = lineOf(invoice.id);
    const paymentId = paymentIdOf(invoice.id);
    const originalInvoiceLedger = db.prepare(`
      SELECT id, debit, credit, voided FROM customer_ledger
      WHERE customer_id = ? AND reference_no = ? AND transaction_type = 'INVOICE'
    `).get(customerId, invoice.invoice_no) as { id: number; debit: number; credit: number; voided: number };
    const paymentLedgerBefore = db.prepare(`
      SELECT id, debit, credit, voided FROM customer_ledger
      WHERE customer_id = ? AND transaction_type = 'PAYMENT'
      ORDER BY id DESC LIMIT 1
    `).get(customerId) as { id: number; debit: number; credit: number; voided: number };

    // The customer owes 40: 60 invoiced less 20 paid.
    expect(Number((db.prepare('SELECT current_balance FROM customers WHERE id = ?').get(customerId) as { current_balance: number }).current_balance)).toBe(40);

    const editRes = await request(app)
      .put(`/api/invoices/${invoice.id}`)
      .set('Cookie', cookie)
      .send({
        invoice_no: invoice.invoice_no,
        customer_id: customerId,
        invoice_date: AS_OF,
        due_date: DUE,
        status: 'Unpaid',
        total_amount: 80,
        items: [{
          id: line.id,
          item_id: item,
          quantity: 4,
          unit_price: 20,
          tax_rate: 0,
          reservation_id: line.reservation_id,
        }],
        warehouse_id: warehouseId,
      });

    expect(editRes.status).toBe(200);
    expect(editRes.body.total_amount).toBe(80);
    expect(editRes.body.paid_amount).toBe(20);
    expect(editRes.body.balance_amount).toBe(60);
    expect(Number((db.prepare('SELECT current_balance FROM customers WHERE id = ?').get(customerId) as { current_balance: number }).current_balance)).toBe(60);

    const oldLedgerRow = db.prepare(
      'SELECT voided FROM customer_ledger WHERE id = ?',
    ).get(originalInvoiceLedger.id) as { voided: number };
    expect(oldLedgerRow.voided).toBe(1);
    expect(db.prepare(`
      SELECT id FROM customer_ledger
      WHERE customer_id = ? AND transaction_type = 'REVERSAL:INVOICE'
        AND reversed_by = ? AND voided = 0
    `).get(customerId, originalInvoiceLedger.id)).toBeDefined();
    expect(db.prepare(`
      SELECT debit, credit FROM customer_ledger
      WHERE customer_id = ? AND reference_no = ? AND transaction_type = 'INVOICE'
        AND voided = 0 AND reversed_by IS NULL
    `).get(customerId, invoice.invoice_no)).toEqual({ debit: 80, credit: 0 });
    expect(db.prepare(
      'SELECT id FROM payments WHERE id = ?',
    ).get(paymentId)).toBeDefined();
    expect(db.prepare(
      'SELECT id, debit, credit, voided FROM customer_ledger WHERE id = ?',
    ).get(paymentLedgerBefore.id)).toEqual(paymentLedgerBefore);
  });

  it('rolls back the row update, the payment deletion and the stock reversal when a new line is short', async () => {
    const customerId = await newCustomer('Edit-Rollback Customer');
    const item = await createItem(`Edit-Rollback ${Date.now()}`, cookie);
    await purchaseStock(item, warehouseId, 6, 10, cookie, '2026-10-01');
    const invoice = await createInvoiceWithPayment(customerId, item, 3, 20, 20);
    const line = lineOf(invoice.id);
    const paymentId = paymentIdOf(invoice.id);

    // 6 bought, 3 sold: 3 physically left.
    expect(physicalTotal(item)).toBe(3);

    const before = editSnapshot(invoice.id, customerId);

    // Delete the payment AND ask for 10 units. The edit writes the invoice row
    // (total 200), deletes the payment, reverses the 3 sold units and deletes
    // the line rows, then fails: only 6 units exist, not 10.
    const editRes = await request(app)
      .put(`/api/invoices/${invoice.id}`)
      .set('Cookie', cookie)
      .send({
        invoice_no: invoice.invoice_no,
        customer_id: customerId,
        invoice_date: AS_OF,
        due_date: DUE,
        status: 'Unpaid',
        total_amount: 200,
        items: [{
          id: line.id,
          item_id: item,
          quantity: 10,
          unit_price: 20,
          tax_rate: 0,
          reservation_id: line.reservation_id,
        }],
        warehouse_id: warehouseId,
        deleted_payments: [paymentId],
      });

    expect(editRes.status).toBe(400);
    expect(String(editRes.body.error)).toMatch(/stock/i);

    // Every earlier write must be gone, not just the failing line.
    expect(editSnapshot(invoice.id, customerId)).toEqual(before);
    expect(physicalTotal(item)).toBe(3);
  });
});
