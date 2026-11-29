/**
 * SupplierRefundModel — cash receipt against a supplier credit note.
 * Covers: create (ledger + GL), refundable cap, void reversal.
 */
import Database from 'better-sqlite3';
import { afterAll, describe, expect, test } from '@jest/globals';
import SupplierRefundModel, { creditNoteRefundable } from '../models/SupplierRefund';
import PurchaseReturnModel from '../models/PurchaseReturn';
import AccountingService from '../services/accountingService';
import SupplierLedgerModel from '../models/SupplierLedger';
import StockMovementModel from '../models/StockMovement';
import { createFixtureDb, cleanupFixtureDbs } from './helpers/productionSchema';

afterAll(() => cleanupFixtureDbs());


function setupDb(): Database.Database {
  const db = createFixtureDb({ reference: true });

  db.prepare(`
    INSERT INTO users (username, email, password_hash, full_name, role, is_active)
    VALUES ('admin', 'a@b.c', 'x', 'Admin', 'admin', 1)
  `).run();
  db.prepare(`
    INSERT INTO items (item_code, item_name, unit_of_measure, standard_cost, is_purchased, is_active)
    VALUES ('IT-1', 'Widget', 'Nos', 10, 1, 1)
  `).run();
  db.prepare(`
    INSERT INTO warehouses (warehouse_code, warehouse_name, is_active)
    VALUES ('WH-1', 'Main', 1)
  `).run();
  db.prepare(`
    INSERT INTO suppliers (supplier_code, supplier_name, is_active)
    VALUES ('SUP-1', 'Acme Supplies', 1)
  `).run();

  return db;
}

let seedCounter = 0;

/** Seed a fully-paid purchase + the return against it (disposition stamped). */
function seedReturn(db: Database.Database, opts: { cash?: number; disposition?: string; paidAmount?: number; returnQty?: number } = {}): {
  returnId: number; creditNoteId: number; total: number; purchaseId: number;
} {
  seedCounter += 1;
  const qty = 10;
  const unitCost = 10;
  const total = qty * unitCost;

  const itemResult = db.prepare(`
    INSERT INTO purchases (
      purchase_no, item_id, warehouse_id, quantity, unit_cost, total_cost,
      supplier_id, supplier_name, purchase_date, created_by
    ) VALUES (?, 1, 1, ?, ?, ?, 1, 'Acme Supplies', '2026-07-01', 1)
  `).run(`PURCH-SR-${seedCounter}`, qty, unitCost, total);
  const purchaseId = itemResult.lastInsertRowid as number;

  const batch = db.prepare(`
    INSERT INTO stock_batches (
      batch_no, item_id, warehouse_id, source_type, source_id,
      quantity_original, quantity_remaining, unit_cost, received_date
    ) VALUES (?, 1, 1, 'PURCHASE', ?, ?, ?, ?, '2026-07-01')
  `).run(`BATCH-SR-${seedCounter}`, purchaseId, qty, qty, unitCost);
  // D31: a purchase return draws from bins, so the seeded batch needs one.
  StockMovementModel.syncBatchStockByLocationForNewBatch(Number(batch.lastInsertRowid), 1, qty, db);

  db.prepare(`
    INSERT INTO stock_balances (item_id, warehouse_id, quantity_physical) VALUES (1, 1, ?)
  `).run(qty);
  db.prepare('UPDATE items SET current_stock = ? WHERE id = 1').run(qty);

  // Fully paid → the return must declare a disposition (PRET-06 path).
  const payResult = db.prepare(`
    INSERT INTO payments (payment_no, supplier_id, payment_date, amount, payment_method)
    VALUES (?, 1, '2026-07-01', ?, 'Cash')
  `).run(`PAY-SR-${seedCounter}`, opts.paidAmount ?? total);
  db.prepare(`
    INSERT INTO purchase_allocations (payment_id, purchase_id, amount)
    VALUES (?, ?, ?)
  `).run(payResult.lastInsertRowid as number, purchaseId, opts.paidAmount ?? total);

  if (opts.cash !== undefined && opts.cash > 0) {
    // Seed opening cash (Dr cash against opening equity) for GL context.
    const cash = db.prepare(`SELECT id FROM chart_of_accounts WHERE code = '1000'`).get() as { id: number };
    const equity = db.prepare(`SELECT id FROM chart_of_accounts WHERE code = '3000'`).get() as { id: number } | undefined;
    if (equity) {
      AccountingService.postEntry(db, {
        entry_date: '2026-07-01',
        description: 'opening cash',
        lines: [
          { account_id: cash.id, debit: opts.cash, description: 'opening' },
          { account_id: equity.id, credit: opts.cash, description: 'opening' },
        ],
      });
    }
  }

  const created = PurchaseReturnModel.create(
    {
      return_date: '2026-07-02',
      source_type: 'PURCHASE',
      source_id: purchaseId,
      warehouse_id: 1,
      disposition: opts.disposition ?? 'refund_expected',
      items: [{ source_item_id: purchaseId, quantity: opts.returnQty ?? qty }],
    },
    1,
    db,
    { 'idempotency-key': `sr-return-${Date.now()}-${Math.floor(Math.random() * 1e6)}` }
  );

  const note = db.prepare(`SELECT id FROM credit_notes WHERE source_id = ?`)
    .get(created.id) as { id: number };

  return { returnId: created.id, creditNoteId: note.id, total: (opts.returnQty ?? qty) * unitCost, purchaseId };
}

describe('SupplierRefundModel', () => {
  test('ACCT-013: a refund whose period later closes cannot be voided', () => {
    const db = setupDb();
    const { creditNoteId, total } = seedReturn(db, { cash: 1000, disposition: 'credit_on_account' });

    // Seed the refund while July is open.
    const refund = SupplierRefundModel.create(
      {
        refund_date: '2026-07-03',
        credit_note_id: creditNoteId,
        amount: total,
        payment_method: 'cash',
      },
      1,
      db
    );
    expect(refund.status).toBe('POSTED');

    const ledgerBefore = db.prepare(
      `SELECT id, voided FROM supplier_ledger ORDER BY id`
    ).all();

    // Close the period the refund is dated in, then try to void it.
    db.prepare(`
      INSERT INTO accounting_periods (period_name, start_date, end_date, status)
      VALUES ('2026-07', '2026-07-01', '2026-07-31', 'open')
      ON CONFLICT(period_name) DO NOTHING
    `).run();
    db.prepare(`UPDATE accounting_periods SET status = 'closed' WHERE period_name = '2026-07'`).run();

    expect(() =>
      SupplierRefundModel.void(refund.id, 1, 'closed-period void attempt', db)
    ).toThrow(/inside closed accounting period/);

    const ledgerAfter = db.prepare(
      `SELECT id, voided FROM supplier_ledger ORDER BY id`
    ).all();
    expect(ledgerAfter).toEqual(ledgerBefore);
  });

  test('PRET-002: expected money leaves a refundable credit without recording cash', () => {
    const db = setupDb();
    const { creditNoteId, total } = seedReturn(db);

    expect(db.prepare('SELECT * FROM supplier_refunds').all()).toEqual([]);
    expect(creditNoteRefundable(creditNoteId, db)).toBe(total);
    const cash = db.prepare<[], { amount: number }>(`SELECT COALESCE(SUM(j.debit-j.credit),0) AS amount
      FROM journal_lines j JOIN chart_of_accounts a ON a.id=j.account_id
      WHERE a.code='1000' AND j.voided=0`).get();
    expect(cash?.amount).toBe(0);
  });

  test('PRET-002: actual refunds cannot exceed payments or reuse them on another return', () => {
    const db = setupDb();
    const first = seedReturn(db, { disposition: 'credit_on_account', paidAmount: 40, returnQty: 5 });

    expect(creditNoteRefundable(first.creditNoteId, db)).toBe(40);
    expect(() => SupplierRefundModel.create({
      refund_date: '2026-07-03', credit_note_id: first.creditNoteId, amount: 41,
    }, 1, db)).toThrow(/exceeds the refundable/);
    SupplierRefundModel.create({ refund_date: '2026-07-03', credit_note_id: first.creditNoteId, amount: 40 }, 1, db);
    const second = PurchaseReturnModel.create({
      return_date: '2026-07-04', source_type: 'PURCHASE', source_id: first.purchaseId,
      warehouse_id: 1, disposition: 'credit_on_account',
      items: [{ source_item_id: first.purchaseId, quantity: 5 }],
    }, 1, db, { 'idempotency-key': `sr-return2-${Date.now()}-${Math.floor(Math.random() * 1e6)}` });
    const note = db.prepare<[number], { id: number }>('SELECT id FROM credit_notes WHERE source_id = ?').get(second.id);
    if (!note) throw new Error('Missing second credit note');
    expect(creditNoteRefundable(note.id, db)).toBe(0);
    expect(() => SupplierRefundModel.create({
      refund_date: '2026-07-04', credit_note_id: note.id, amount: 1,
    }, 1, db)).toThrow(/exceeds the refundable/);
  });

  test('ACCT-013: a void that would overdraw later cash spending rolls back every effect', () => {
    const db = setupDb();
    const { creditNoteId, total } = seedReturn(db, { disposition: 'credit_on_account' });
    const refund = SupplierRefundModel.create(
      { refund_date: '2026-07-03', credit_note_id: creditNoteId, amount: total }, 1, db
    );
    const cash = AccountingService.getAccountByCode(db, '1000');
    const expense = AccountingService.getAccountByCode(db, '6000');
    if (!cash || !expense) throw new Error('Missing fixture accounts');
    AccountingService.postEntry(db, {
      entry_date: '2026-07-04', description: 'Later spending of supplier refund',
      lines: [{ account_id: expense.id, debit: total }, { account_id: cash.id, credit: total }],
    });
    const ledgerBefore = db.prepare('SELECT * FROM supplier_ledger ORDER BY id').all();
    const journalBefore = db.prepare('SELECT * FROM journal_lines ORDER BY id').all();
    const activityBefore = db.prepare('SELECT * FROM activity_log ORDER BY id').all();

    expect(() => SupplierRefundModel.void(refund.id, 1, 'wrong receipt', db))
      .toThrow(/Reverse the later spending first/);

    expect(SupplierRefundModel.getById(refund.id, db)?.status).toBe('POSTED');
    expect(db.prepare('SELECT * FROM supplier_ledger ORDER BY id').all()).toEqual(ledgerBefore);
    expect(db.prepare('SELECT * FROM journal_lines ORDER BY id').all()).toEqual(journalBefore);
    expect(db.prepare('SELECT * FROM activity_log ORDER BY id').all()).toEqual(activityBefore);
  });

  test('create collects a credit-note refund: ledger debit, GL posting, refundable drops', () => {
    const db = setupDb();
    const { creditNoteId, total } = seedReturn(db, { cash: 1000, disposition: 'credit_on_account' });

    expect(creditNoteRefundable(creditNoteId, db)).toBe(total);

    const refund = SupplierRefundModel.create(
      {
        refund_date: '2026-07-03',
        credit_note_id: creditNoteId,
        amount: total,
        payment_method: 'cash',
      },
      1,
      db
    );

    expect(refund.status).toBe('POSTED');
    expect(refund.amount).toBe(total);
    expect(refund.refund_no).toMatch(/^SR-\d{4}-\d{4}$/);

    // Ledger: SUPPLIER_REFUND debit restores the supplier balance to ~0.
    const balance = db.prepare(
      `SELECT balance FROM supplier_ledger WHERE supplier_id = 1 ORDER BY id DESC LIMIT 1`
    ).get() as { balance: number };
    expect(Math.abs(balance.balance)).toBeLessThan(0.01);

    // GL: Dr Cash / Cr AP posted by reference.
    const gl = db.prepare(`
      SELECT SUM(jl.debit) AS dr, SUM(jl.credit) AS cr
      FROM journal_lines jl
      WHERE jl.reference_type = 'REFUND_RECEIPT' AND jl.reference_id = ? AND jl.voided = 0
      GROUP BY jl.journal_entry_id
    `).all(refund.id) as Array<{ dr: number; cr: number }>;
    expect(gl).toHaveLength(1);
    expect(gl[0].dr).toBeCloseTo(total);
    expect(gl[0].cr).toBeCloseTo(total);

    expect(creditNoteRefundable(creditNoteId, db)).toBe(0);
  });

  test('rejects a refund exceeding the refundable balance', () => {
    const db = setupDb();
    const { creditNoteId, total } = seedReturn(db, { cash: 1000, disposition: 'credit_on_account' });

    expect(() =>
      SupplierRefundModel.create(
        { refund_date: '2026-07-03', credit_note_id: creditNoteId, amount: total + 1 },
        1, db
      )
    ).toThrow(/exceeds the refundable/);
  });

  test('refund_expected leaves the credit outstanding until cash is explicitly received', () => {
    const db = setupDb();
    const { creditNoteId, total } = seedReturn(db, { cash: 1000 });

    expect(creditNoteRefundable(creditNoteId, db)).toBe(total);
    expect(db.prepare('SELECT * FROM supplier_refunds').all()).toEqual([]);
    SupplierRefundModel.create({
      refund_date: '2026-07-03', credit_note_id: creditNoteId, amount: total,
    }, 1, db);
    expect(creditNoteRefundable(creditNoteId, db)).toBe(0);

    const refunds = db.prepare(
      `SELECT * FROM supplier_refunds WHERE credit_note_id = ? AND status = 'POSTED'
    `).all(creditNoteId) as Array<{ amount: number; refund_no: string }>;
    expect(refunds).toHaveLength(1);
    expect(refunds[0].amount).toBe(total);

    // Ledger: CREDIT_NOTE credit + SUPPLIER_REFUND debit → balance ~0.
    const balance = db.prepare(
      `SELECT balance FROM supplier_ledger WHERE supplier_id = 1 ORDER BY id DESC LIMIT 1`
    ).get() as { balance: number };
    expect(Math.abs(balance.balance)).toBeLessThan(0.01);
  });

  test('an explicit supplier refund receipt works with zero opening cash', () => {
    const db = setupDb();

    // The refund is money IN from the supplier — no funds guard applies,
    // so zero opening cash must not block the return or the collection.
    const { creditNoteId, total } = seedReturn(db, { cash: 0 });
    SupplierRefundModel.create({
      refund_date: '2026-07-03', credit_note_id: creditNoteId, amount: total,
    }, 1, db);

    const returns = db.prepare(`SELECT COUNT(*) AS n FROM purchase_returns`).get() as { n: number };
    const notes = db.prepare(`SELECT COUNT(*) AS n FROM credit_notes`).get() as { n: number };
    const refunds = db.prepare(`SELECT COUNT(*) AS n FROM supplier_refunds`).get() as { n: number };
    expect(returns.n).toBe(1);
    expect(notes.n).toBe(1);
    expect(refunds.n).toBe(1);
    expect(creditNoteRefundable(creditNoteId, db)).toBe(0);
    expect(total).toBeGreaterThan(0);
  });

  test('PRET-002: a return with a receipted claim voids only after the receipt reverses', () => {
    const db = setupDb();
    const { returnId, creditNoteId } = seedReturn(db, { cash: 1000 });

    SupplierRefundModel.create({
      refund_date: '2026-07-03', credit_note_id: creditNoteId, amount: 100,
    }, 1, db);
    const refund = db.prepare(
      `SELECT id FROM supplier_refunds WHERE credit_note_id = ? AND status = 'POSTED'`
    ).get(creditNoteId) as { id: number };
    expect(refund).toBeDefined();

    // The receipted claim blocks the return void (D19): void the receipt first.
    expect(() => PurchaseReturnModel.voidReturn(returnId, 1, 'blocked', db))
      .toThrow(/recorded receipt/);

    SupplierRefundModel.void(refund.id, 1, 'wrong amount', db);
    PurchaseReturnModel.voidReturn(returnId, 1, 'PRET-001 regression', db);

    // The claim was released to CANCELLED with the return.
    const claim = db.prepare(
      `SELECT status FROM supplier_refund_claims WHERE return_id = ?`
    ).get(returnId) as { status: string };
    expect(claim.status).toBe('CANCELLED');

    // GL: receipt + return reversal groups fully voided.
    const live = db.prepare(`
      SELECT COUNT(*) AS n FROM journal_lines
      WHERE voided = 0
        AND ((reference_type IN ('SUPPLIER_REFUND', 'REFUND_RECEIPT') AND reference_id = ?)
          OR (reference_type = 'PURCHASE_RETURN' AND reference_id = ?))
    `).get(refund.id, returnId) as { n: number };
    expect(live.n).toBe(0);

    // Cash account holds only the seeded opening balance.
    const cash = db.prepare(`
      SELECT COALESCE(SUM(jl.debit - jl.credit), 0) AS net
      FROM journal_lines jl JOIN chart_of_accounts a ON a.id = jl.account_id
      WHERE a.code = '1000' AND jl.voided = 0
    `).get() as { net: number };
    expect(cash.net).toBeCloseTo(1000, 2);

    // Subledger: the supplier position returns to its pre-return value (~0).
    const balance = db.prepare(
      `SELECT balance FROM supplier_ledger WHERE supplier_id = 1 ORDER BY id DESC LIMIT 1`
    ).get() as { balance: number };
    expect(Math.abs(balance.balance)).toBeLessThan(0.01);
  });

  test('PRET-001 legacy: voiding a return cascades to a pre-claim SUPPLIER_REFUND row', () => {
    const db = setupDb();
    const { returnId, creditNoteId, total } = seedReturn(db, { cash: 1000 });

    // Backfilled legacy shape: a POSTED refund with a legacy GL group and a
    // received-up claim carrying no allocation rows (pre-PRET-002 data).
    const claim = db.prepare(
      'SELECT id, supplier_id FROM supplier_refund_claims WHERE return_id = ?'
    ).get(returnId) as { id: number; supplier_id: number };
    db.prepare(
      `UPDATE supplier_refund_claims SET status = 'RECEIVED', received_amount = ? WHERE id = ?`
    ).run(total, claim.id);
    const ins = db.prepare(`
      INSERT INTO supplier_refunds
        (refund_no, supplier_id, credit_note_id, refund_date, amount, payment_method, status, created_by)
      VALUES ('SR-LEGACY-1', ?, ?, '2026-07-03', ?, 'Cash', 'POSTED', 1)
    `).run(claim.supplier_id, creditNoteId, total);
    const refundId = ins.lastInsertRowid as number;
    const cashAcc = db.prepare(`SELECT id FROM chart_of_accounts WHERE code = '1000'`).get() as { id: number };
    const ap = db.prepare(`SELECT id FROM chart_of_accounts WHERE code = '2000'`).get() as { id: number };
    AccountingService.postEntry(db, {
      entry_date: '2026-07-03', description: 'legacy refund', created_by: 1,
      reference_type: 'SUPPLIER_REFUND', reference_id: refundId,
      lines: [
        { account_id: cashAcc.id, debit: total, description: 'legacy refund' },
        { account_id: ap.id, credit: total, description: 'legacy refund' },
      ],
    });
    SupplierLedgerModel.createEntry({
      supplier_id: claim.supplier_id, transaction_date: '2026-07-03',
      transaction_type: 'SUPPLIER_REFUND', reference_no: 'SR-LEGACY-1',
      debit: total, credit: 0, description: 'legacy refund',
    }, db);
    SupplierLedgerModel.rebuildBalances(claim.supplier_id, db);

    // No allocation rows → the guard does not fire; the legacy cascade voids
    // the POSTED refund together with the return.
    PurchaseReturnModel.voidReturn(returnId, 1, 'PRET-001 legacy cascade', db);

    const after = db.prepare(`SELECT status FROM supplier_refunds WHERE id = ?`)
      .get(refundId) as { status: string };
    expect(after.status).toBe('VOIDED');
    const live = db.prepare(`
      SELECT COUNT(*) AS n FROM journal_lines
      WHERE voided = 0 AND reference_type = 'SUPPLIER_REFUND' AND reference_id = ?
    `).get(refundId) as { n: number };
    expect(live.n).toBe(0);
    const cash = db.prepare(`
      SELECT COALESCE(SUM(jl.debit - jl.credit), 0) AS net
      FROM journal_lines jl JOIN chart_of_accounts a ON a.id = jl.account_id
      WHERE a.code = '1000' AND jl.voided = 0
    `).get() as { net: number };
    expect(cash.net).toBeCloseTo(1000, 2);
    const claimStatus = db.prepare(
      `SELECT status FROM supplier_refund_claims WHERE id = ?`
    ).get(claim.id) as { status: string };
    expect(claimStatus.status).toBe('CANCELLED');
  });

  test('void reverses ledger + GL and restores the refundable balance', () => {
    const db = setupDb();
    const { creditNoteId, total } = seedReturn(db, { cash: 1000, disposition: 'credit_on_account' });

    const refund = SupplierRefundModel.create(
      { refund_date: '2026-07-03', credit_note_id: creditNoteId, amount: total },
      1, db
    );

    const voided = SupplierRefundModel.void(refund.id, 1, 'wrong amount', db);
    expect(voided.status).toBe('VOIDED');

    expect(creditNoteRefundable(creditNoteId, db)).toBe(total);

    // GL reversed (all lines voided by reference).
    const gl = db.prepare(`
      SELECT COUNT(*) AS n FROM journal_lines jl
      WHERE jl.reference_type = 'REFUND_RECEIPT' AND jl.reference_id = ? AND jl.voided = 0
    `).get(refund.id) as { n: number };
    expect(gl.n).toBe(0);

    // Voiding an already-voided refund fails.
    expect(() => SupplierRefundModel.void(refund.id, 1, '', db))
      .toThrow(/Only POSTED/);
  });
});
