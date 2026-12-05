import db from '../config/database';
import ledgerUtils from '../utils/ledgerUtils';
import {
  getAuthCookie,
  createCustomer,
  createItem,
  purchaseStock,
} from './helpers/invoiceReturnSpec';
import { InvoiceCreationService } from '../services/InvoiceCreationService';
import { UnappliedCashService } from '../services/unappliedCashService';
import { StockReservationModel } from '../models/StockReservation';
import { setFeatureEnabled } from '../utils/featureFlags';
import type { InvoiceCreationInput } from '../services/invoiceCreationTypes';

describe('InvoiceCreationService', () => {
  let authCookie = '';
  let customerId = 0;
  let itemId = 0;
  let warehouseId = 0;
  let userId = 0;

  beforeAll(async () => {
    authCookie = await getAuthCookie();
    expect(authCookie).not.toBe('');

    warehouseId = (db.prepare('SELECT id FROM warehouses ORDER BY id LIMIT 1').get() as { id: number }).id;
    customerId = await createCustomer('Invoice Creation Service Customer', authCookie);
    itemId = await createItem('Invoice Creation Service Item', authCookie);
    await purchaseStock(itemId, warehouseId, 10, 20, authCookie);

    const user = db.prepare('SELECT id FROM users WHERE username = ?').get('admin') as { id: number };
    userId = user.id;
  });

  function input(overrides: Partial<InvoiceCreationInput> = {}): InvoiceCreationInput {
    return {
      source: 'DIRECT',
      userId,
      customerId,
      invoiceDate: '2026-09-25',
      dueDate: '2026-10-10',
      items: [{ item_id: itemId, quantity: 2, unit_price: 50, tax_rate: 0 }],
      ...overrides,
    };
  }

  it('creates the invoice, stock movements, ledger, and GL in one transaction', () => {
    const service = new InvoiceCreationService(db);

    const result = service.create(input());

    expect(result.replayed).toBe(false);
    expect(result.totalAmount).toBe(100);
    expect(result.paidAmount).toBe(0);
    expect(result.balanceAmount).toBe(100);

    const invoice = db.prepare('SELECT total_amount, paid_amount, balance_amount, source_type FROM invoices WHERE id = ?')
      .get(result.invoiceId) as { total_amount: number; paid_amount: number; balance_amount: number; source_type: string };
    expect(Number(invoice.total_amount)).toBe(100);
    expect(Number(invoice.paid_amount)).toBe(0);
    expect(Number(invoice.balance_amount)).toBe(100);
    expect(invoice.source_type).toBe('DIRECT');

    const item = db.prepare('SELECT quantity, unit_price, amount FROM invoice_items WHERE invoice_id = ?')
      .get(result.invoiceId) as { quantity: number; unit_price: number; amount: number };
    expect(Number(item.quantity)).toBe(2);
    expect(Number(item.amount)).toBe(100);

    const stock = db.prepare('SELECT quantity_physical AS quantity FROM stock_balances WHERE item_id = ? AND warehouse_id = ?')
      .get(itemId, warehouseId) as { quantity: number };
    expect(Number(stock.quantity)).toBe(8);

    const ledger = db.prepare(`
      SELECT COALESCE(SUM(debit), 0) AS debit, COALESCE(SUM(credit), 0) AS credit
      FROM customer_ledger
      WHERE customer_id = ? AND transaction_type = 'INVOICE' AND voided = 0
    `).get(customerId) as { debit: number; credit: number };
    expect(Number(ledger.debit)).toBe(100);
    expect(Number(ledger.credit)).toBe(0);

    const gl = db.prepare(`
      SELECT COALESCE(SUM(debit), 0) AS debit, COALESCE(SUM(credit), 0) AS credit
      FROM journal_lines
      WHERE reference_type = 'INVOICE' AND reference_id = ? AND voided = 0
    `).get(result.invoiceId) as { debit: number; credit: number };
    expect(Number(gl.debit)).toBe(Number(gl.credit));
    expect(Number(gl.debit)).toBeGreaterThan(0);
  });

  it('replays the same idempotent request without creating a second invoice', () => {
    const service = new InvoiceCreationService(db);
    const requestInput = input({
      idempotency: { scope: 'invoice_create_test', key: 'service-test-key-001', hash: 'hash-001' },
    });

    const first = service.create(requestInput);
    const second = service.create(requestInput);

    expect(second.replayed).toBe(true);
    expect(second.invoiceId).toBe(first.invoiceId);
    expect(Number((db.prepare('SELECT COUNT(*) AS count FROM invoices WHERE customer_id = ?').get(customerId) as { count: number }).count)).toBe(2);
  });

  it('rejects a client total that disagrees with server line totals', () => {
    const service = new InvoiceCreationService(db);

    expect(() => service.create(input({ totalAmount: 101 }))).toThrow('total_amount disagrees');
  });

  it('re-foots the customer ledger chain when an invoice is backdated', async () => {
    const service = new InvoiceCreationService(db);
    const backdatedCustomerId = await createCustomer('Backdated Ledger Customer', authCookie);

    service.create(input({
      customerId: backdatedCustomerId,
      invoiceDate: '2026-09-20',
      items: [{ item_id: itemId, quantity: 1, unit_price: 100, tax_rate: 0 }],
      recordPayment: true,
      payment: { amount: 100, payment_method: 'Cash', payment_date: '2026-09-20' },
    }));
    service.create(input({
      customerId: backdatedCustomerId,
      invoiceDate: '2026-09-10',
      items: [{ item_id: itemId, quantity: 1, unit_price: 50, tax_rate: 0 }],
    }));

    const rows = db.prepare(`
      SELECT debit, credit, balance FROM customer_ledger
      WHERE customer_id = ? AND voided = 0
      ORDER BY transaction_date ASC, id ASC
    `).all(backdatedCustomerId) as Array<{ debit: number; credit: number; balance: number }>;
    expect(rows).toHaveLength(3);

    let running = 0;
    for (const row of rows) {
      running += Number(row.debit) - Number(row.credit);
      expect(Number(row.balance)).toBeCloseTo(running, 2);
    }
    expect(ledgerUtils.recalcCustomerBalanceFromLedger(backdatedCustomerId)).toBeCloseTo(running, 2);
  });

  it('never treats held unapplied cash as return credit during invoice creation', async () => {
    const cashCustomerId = await createCustomer('Held cash invoice customer', authCookie);
    new UnappliedCashService(db).receive({ customerId: cashCustomerId, amount: 500, date: '2026-09-25', paymentMethod: 'Cash' });
    const service = new InvoiceCreationService(db);
    expect(() => service.create(input({ customerId: cashCustomerId, creditOffset: 50 }))).toThrow();
    const created = service.create(input({ customerId: cashCustomerId }));
    expect(created.balanceAmount).toBe(100);
    expect(created.paidAmount).toBe(0);
    expect(db.prepare('SELECT current_balance,credit_balance FROM customers WHERE id=?').get(cashCustomerId)).toEqual({ current_balance: 100, credit_balance: 0 });
    expect(db.prepare("SELECT remaining_amount,consumed_amount FROM customer_credit_sources WHERE customer_id=? AND kind='UNAPPLIED_CASH'").get(cashCustomerId)).toEqual({ remaining_amount: 500, consumed_amount: 0 });
  });

  it('keeps reservation and FIFO line order, movement costs, and COGS for mixed multi-batch lines', async () => {
    setFeatureEnabled(db, 'feature_batch_locations', true);
    const reservedItemId = await createItem(`Mixed reserved ${Date.now()}`, authCookie);
    const fifoItemId = await createItem(`Mixed FIFO ${Date.now()}`, authCookie);
    await purchaseStock(reservedItemId, warehouseId, 10, 30, authCookie, '2026-10-01');
    await purchaseStock(fifoItemId, warehouseId, 2, 10, authCookie, '2026-10-01');
    await purchaseStock(fifoItemId, warehouseId, 5, 20, authCookie, '2026-10-05');

    const reservedBatch = db.prepare(
      'SELECT id FROM stock_batches WHERE item_id = ? ORDER BY received_date, id LIMIT 1',
    ).get(reservedItemId) as { id: number };
    const reservedLocation = db.prepare(
      "SELECT id FROM locations WHERE warehouse_id = ? AND location_code = 'DEFAULT'",
    ).get(warehouseId) as { id: number };
    const reservation = StockReservationModel.create({
      item_id: reservedItemId,
      warehouse_id: warehouseId,
      location_id: reservedLocation.id,
      batch_id: reservedBatch.id,
      quantity_reserved: 4,
      reference_doctype: 'SALES_ORDER',
      reference_docno: `MIXED-${Date.now()}`,
      reference_line_id: 1,
    }, db);

    const result = new InvoiceCreationService(db).create(input({
      items: [
        { item_id: reservedItemId, quantity: 2, unit_price: 50, tax_rate: 0, reservation_id: reservation.id },
        { item_id: fifoItemId, quantity: 3, unit_price: 50, tax_rate: 0 },
      ],
    }));
    const movements = db.prepare(`
      SELECT item_id, batch_id, quantity, unit_cost
      FROM stock_movements
      WHERE reference_docno = ? AND movement_type = 'SALE'
      ORDER BY id
    `).all(result.invoiceNo) as Array<{ item_id: number; batch_id: number; quantity: number; unit_cost: number }>;

    expect(movements).toEqual([
      { item_id: reservedItemId, batch_id: reservedBatch.id, quantity: -2, unit_cost: 30 },
      expect.objectContaining({ item_id: fifoItemId, quantity: -2, unit_cost: 10 }),
      expect.objectContaining({ item_id: fifoItemId, quantity: -1, unit_cost: 20 }),
    ]);
    expect(result.cogsAmount).toBe(100);
    expect(db.prepare('SELECT status, quantity_reserved FROM stock_reservations WHERE id = ?')
      .get(reservation.id)).toEqual({ status: 'ACTIVE', quantity_reserved: 2 });
    setFeatureEnabled(db, 'feature_batch_locations', false);
  });

  // Characterization before refactoring the transaction: a refusal on a later
  // line must undo everything the earlier lines already wrote.
  it('rolls the whole transaction back when a later line refuses', () => {
    const service = new InvoiceCreationService(db);
    const snapshot = () => ({
      invoices: (db.prepare('SELECT COUNT(*) AS c FROM invoices WHERE customer_id = ?').get(customerId) as { c: number }).c,
      invoiceItems: (db.prepare('SELECT COUNT(*) AS c FROM invoice_items').get() as { c: number }).c,
      movements: (db.prepare('SELECT COUNT(*) AS c FROM stock_movements').get() as { c: number }).c,
      ledger: (db.prepare('SELECT COUNT(*) AS c FROM customer_ledger WHERE customer_id = ?').get(customerId) as { c: number }).c,
      journal: (db.prepare('SELECT COUNT(*) AS c FROM journal_lines').get() as { c: number }).c,
      physical: Number((db.prepare('SELECT quantity_physical AS q FROM stock_balances WHERE item_id = ? AND warehouse_id = ?')
        .get(itemId, warehouseId) as { q: number }).q),
      batchTotal: Number((db.prepare('SELECT COALESCE(SUM(quantity_remaining), 0) AS q FROM stock_batches WHERE item_id = ?')
        .get(itemId) as { q: number }).q),
    });
    const before = snapshot();

    // Line 1 is valid and would consume stock and write GL. Line 2 names a
    // reservation that does not exist, so the service refuses after line 1.
    expect(() => service.create(input({
      items: [
        { item_id: itemId, quantity: 1, unit_price: 50, tax_rate: 0 },
        { item_id: itemId, quantity: 1, unit_price: 50, tax_rate: 0, reservation_id: 999999 },
      ],
    }))).toThrow(/Reservation 999999 is not active or does not exist/);

    expect(snapshot()).toEqual(before);
  });

  it('a replay echoes the stored invoice and does not consume stock again', () => {
    const service = new InvoiceCreationService(db);
    const request = input({
      payments: [{ amount: 40, payment_method: 'Cash' }],
      idempotency: { scope: 'invoice_create_test', key: 'service-test-key-002', hash: 'hash-002' },
    });

    const first = service.create(request);
    const physicalAfterFirst = Number((db.prepare('SELECT quantity_physical AS q FROM stock_balances WHERE item_id = ? AND warehouse_id = ?')
      .get(itemId, warehouseId) as { q: number }).q);
    const invoicesAfterFirst = Number((db.prepare('SELECT COUNT(*) AS c FROM invoices WHERE customer_id = ?').get(customerId) as { c: number }).c);
    const second = service.create(request);

    expect(second.replayed).toBe(true);
    expect(second.invoiceId).toBe(first.invoiceId);
    expect(second.totalAmount).toBe(first.totalAmount);
    expect(second.paidAmount).toBe(40);
    expect(second.balanceAmount).toBe(first.totalAmount - 40);
    expect(Number((db.prepare('SELECT quantity_physical AS q FROM stock_balances WHERE item_id = ? AND warehouse_id = ?')
      .get(itemId, warehouseId) as { q: number }).q)).toBe(physicalAfterFirst);
    expect(Number((db.prepare('SELECT COUNT(*) AS c FROM invoices WHERE customer_id = ?').get(customerId) as { c: number }).c)).toBe(invoicesAfterFirst);
  });
});
