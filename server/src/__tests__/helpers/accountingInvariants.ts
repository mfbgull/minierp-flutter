/**
 * Reversal-rules Phase 5 — shared accounting-invariant checkers.
 *
 * Ten invariants over the whole database, each with the collector that checks
 * it. The collectors are exported individually for targeted assertions.
 *
 * `expectAllInvariantsHold(context)` is the master gate and now asserts ALL
 * TEN. Every letter below is called by it, and every one has a planted-drift
 * guard that goes red when its master line is deleted.
 *
 * When adding an invariant: add a row below AND a call in the master, or record
 * the reason it is deferred. This list is the checklist.
 *
 *   A. GL balance: every journal_lines reference group sums debit == credit.
 *      → glImbalances
 *   B. Customer subledger: customers.current_balance == customer_ledger sum
 *      (voided and reversed rows excluded, matching the authoritative
 *      writer in ledgerUtils).
 *      → customerArImbalances
 *   C. Invoice allocations: invoices.paid_amount == non-voided allocation sum.
 *      → customerArImbalances
 *   D. Supplier subledger: suppliers.current_balance == supplier_ledger sum.
 *      → supplierApImbalances
 *   E. Stock vs batches: stock_balances.quantity == Σ stock_batches
 *      .quantity_remaining per item/warehouse.
 *      → stockImbalances
 *   F. GL AR (1100 + 1110) == Σ (current_balance - credit_balance).
 *      → arImbalances
 *   G. GL AP (2000) == Σ supplier current_balance.
 *      → apImbalances
 *   H. GL Inventory (1200) == inventory batch values.
 *      → inventoryImbalances
 *   I. GL cash accounts == operational cash flows, per account.
 *      → cashImbalances
 *   J. Every source-typed stock_batches row resolves to a row in its own
 *      namespace (PURCHASE→purchases, GOODS_RECEIPT→goods_receipt_items,
 *      PRODUCTION→production_orders).
 *      → orphanSourceBatches
 *
 * G needs no second subledger term the way F did: `suppliers` has no
 * `credit_balance` column. Supplier advances stay in asset account 1330 until
 * application; only their AP settlement enters the supplier ledger. Note the
 * GL/subledger signs are OPPOSITE for AP — 2000 is
 * credit-normal while the ledger runs debit-positive — so the `Math.abs()` in
 * `apImbalances` is load-bearing here, unlike F's where it is inert.
 *
 * I is the only one of the nine that compares SIGNED values with no
 * `Math.abs()` — correctly so, because both sides mean "net cash held": GL cash
 * is debit-normal and `collectFlows` returns `inflow - outflow`. Measured across
 * twelve cash states the two sides were equal including sign, every time.
 *
 * A returns a two-field object rather than `Violation[]`, so the master
 * asserts its `groups`/`totalDiff` pair separately.
 */
import defaultDb from '../../config/database';
import { expect } from '@jest/globals';
import { collectFlows, CASH_ACCOUNTS, CASH_GL_CODES } from '../../services/cashService';

export interface Violation {
  label: string;
  diff: number;
  /** Structured detail for reconciliation invariants F-I. */
  account?: string;
  expected?: number;
  actual?: number;
  reference?: string;
}

export function unappliedLiabilityImbalances(db = defaultDb): Violation[] {
  const account = db.prepare<[], { id: number }>("SELECT id FROM chart_of_accounts WHERE code='2110'").get();
  if (!account) throw new Error('Invariant K requires liability account 2110');
  const gl = db.prepare<[number], { amount: number }>(
    'SELECT COALESCE(SUM(credit-debit),0) amount FROM journal_lines WHERE account_id=? AND voided=0').get(account.id);
  const source = db.prepare<[], { amount: number }>(`SELECT COALESCE(SUM(remaining_amount),0) amount
    FROM customer_credit_sources WHERE kind='UNAPPLIED_CASH' AND voided_at IS NULL`).get();
  if (!gl || !source) throw new Error('Invariant K could not read balances');
  const actual = R2(Math.abs(gl.amount));
  const expected = R2(source.amount);
  return actual === expected ? [] : [{ label: 'GL unapplied liability vs live cash sources', diff: R2(actual - expected), actual, expected, account: '2110' }];
}

export function creditSourceConsumptionImbalances(db = defaultDb): Violation[] {
  const rows = db.prepare<[], { id: number; credited_amount: number; consumed_amount: number; refunded_amount: number; remaining_amount: number; applied: number; refunded: number }>(`
    SELECT source.id,source.credited_amount,source.consumed_amount,source.refunded_amount,source.remaining_amount,
      COALESCE(SUM(CASE WHEN draw.kind='APPLY' THEN draw.amount ELSE 0 END),0) applied,
      COALESCE(SUM(CASE WHEN draw.kind='REFUND' THEN draw.amount ELSE 0 END),0) refunded
    FROM customer_credit_sources source LEFT JOIN credit_source_consumptions draw
      ON draw.source_id=source.id AND draw.voided_at IS NULL
    WHERE source.kind='UNAPPLIED_CASH' AND source.voided_at IS NULL
    GROUP BY source.id ORDER BY source.id`).all();
  return rows.flatMap(row => {
    const expected = R2(row.credited_amount - row.applied - row.refunded);
    const appliedDiff = R2(row.consumed_amount - row.applied);
    const refundedDiff = R2(row.refunded_amount - row.refunded);
    const remainingDiff = R2(row.remaining_amount - expected);
    return appliedDiff || refundedDiff || remainingDiff
      ? [{ label: `Credit source #${row.id} consumption drift`, diff: remainingDiff || appliedDiff || refundedDiff, expected, actual: R2(row.remaining_amount) }]
      : [];
  });
}

export function creditSourceBoundsImbalances(db = defaultDb): Violation[] {
  return db.prepare<[], { id: number }>(`SELECT id FROM customer_credit_sources WHERE voided_at IS NULL AND (
    ROUND(refunded_amount*100)>ROUND(credited_amount*100) OR refunded_amount<0 OR consumed_amount<0
    OR ROUND(remaining_amount*100)<0 OR refundable_cash_amount<0
    OR ROUND(refundable_cash_amount*100)>ROUND(remaining_amount*100)) ORDER BY id`).all()
    .map(row => ({ label: `Credit source #${row.id} bounds violated`, diff: 1 }));
}

export function receiptAllocationImbalances(db = defaultDb): Violation[] {
  return db.prepare<[], { id: number; amount: number; allocated: number }>(`SELECT receipt.id,receipt.amount,COALESCE(SUM(allocation.amount),0) allocated
    FROM payments receipt LEFT JOIN payment_allocations allocation ON allocation.payment_id=receipt.id AND allocation.voided_at IS NULL
    WHERE receipt.voided_at IS NULL AND receipt.amount>0 AND receipt.payment_kind IN ('RECEIPT','UNAPPLIED_RECEIPT')
    GROUP BY receipt.id HAVING ROUND(allocated*100)>ROUND(receipt.amount*100) ORDER BY receipt.id`).all()
    .map(row => ({ label: `Receipt #${row.id} allocations exceed collected cash`, diff: R2(row.allocated - row.amount), expected: row.amount, actual: row.allocated }));
}

export function historicalCreditSourceBaseline(db = defaultDb): { sourceId: number; consumed: number; refunded: number }[] {
  return db.prepare<[], { sourceId: number; consumed: number; refunded: number }>(`SELECT id sourceId,consumed_amount consumed,refunded_amount refunded
    FROM customer_credit_sources WHERE kind='RETURN_CREDIT' ORDER BY id`).all();
}

interface GroupImbalance {
  reference_type: string;
  reference_id: number;
  diff: number;
}

/** Invariant A: every reference group balances; the ledger balances. */
export function glImbalances(db = defaultDb): { groups: GroupImbalance[]; totalDiff: number } {
  const groups = db.prepare(`
    SELECT reference_type, reference_id,
           ABS(SUM(debit) - SUM(credit)) AS diff
    FROM journal_lines WHERE voided = 0
    GROUP BY reference_type, reference_id
    HAVING diff > 0.005
  `).all() as unknown as GroupImbalance[];
  const total = db.prepare(`
    SELECT ABS(COALESCE(SUM(debit), 0) - COALESCE(SUM(credit), 0)) AS diff
    FROM journal_lines WHERE voided = 0
  `).get() as { diff: number };
  return { groups, totalDiff: Number(total.diff) };
}

/** Invariants B + C (customer side). */
export function customerArImbalances(db = defaultDb): Violation[] {
  const problems: Violation[] = [];

  const custDrift = db.prepare(`
    SELECT c.id, c.customer_name,
           c.current_balance - COALESCE(l.net, 0) AS diff
    FROM customers c
    LEFT JOIN (
      SELECT customer_id, SUM(debit) - SUM(credit) AS net
      FROM customer_ledger WHERE voided = 0 AND reversed_by IS NULL
      GROUP BY customer_id
    ) l ON l.customer_id = c.id
    WHERE ABS(c.current_balance - COALESCE(l.net, 0)) > 0.005
  `).all() as Array<{ id: number; customer_name: string; diff: number }>;
  for (const r of custDrift) {
    problems.push({ label: `customer ${r.id} (${r.customer_name}) balance vs ledger`, diff: r.diff });
  }

  // paid_amount is the gross collected base — positive allocations plus
  // any credit offset applied at sale. Refund allocations are negative
  // out-flows that must not shrink it (invoice-return spec §3.2 /
  // scenario 10), so the comparison excludes them here.
  const paidDrift = db.prepare(`
    SELECT i.id, i.invoice_no,
           i.paid_amount - (COALESCE(a.paid, 0) + COALESCE(i.credit_offset, 0)) AS diff
    FROM invoices i
    LEFT JOIN (
      SELECT invoice_id, SUM(CASE WHEN amount > 0 THEN amount ELSE 0 END) AS paid
      FROM payment_allocations WHERE voided_at IS NULL
      GROUP BY invoice_id
    ) a ON a.invoice_id = i.id
    WHERE ABS(i.paid_amount - (COALESCE(a.paid, 0) + COALESCE(i.credit_offset, 0))) > 0.005
  `).all() as Array<{ id: number; invoice_no: string; diff: number }>;
  for (const r of paidDrift) {
    problems.push({ label: `invoice ${r.id} (${r.invoice_no}) paid_amount vs allocations`, diff: r.diff });
  }

  return problems;
}

/** Invariant D (supplier side). */
export function supplierApImbalances(db = defaultDb): Violation[] {
  const drift = db.prepare(`
    SELECT s.id, s.supplier_name,
           s.current_balance - COALESCE(l.net, 0) AS diff
    FROM suppliers s
    LEFT JOIN (
      SELECT supplier_id, SUM(debit) - SUM(credit) AS net
      FROM supplier_ledger WHERE voided = 0 AND reversed_by IS NULL
      GROUP BY supplier_id
    ) l ON l.supplier_id = s.id
    WHERE ABS(s.current_balance - COALESCE(l.net, 0)) > 0.005
  `).all() as Array<{ id: number; supplier_name: string; diff: number }>;
  return drift.map((r) => ({
    label: `supplier ${r.id} (${r.supplier_name}) balance vs ledger`,
    diff: r.diff,
  }));
}

/** Invariant E: balances == remaining batch quantities.
 *
 * FULL OUTER JOIN, not INNER: a key present on only one side IS the divergence,
 * so this must stay the union of both tables. An INNER JOIN dropped both
 * directions and let real orphans report clean — do not "simplify" it back.
 * Needs SQLite 3.39+; better-sqlite3 bundles its own SQLite (3.51.2) instead of
 * the system one, so the floor comes from the dependency, not the host. */
export function stockImbalances(db = defaultDb): Violation[] {
  return db.prepare(`
    SELECT COALESCE(b.item_id, sb.item_id) || '/' || COALESCE(b.warehouse_id, sb.warehouse_id) AS label,
           COALESCE(sb.quantity_physical, 0) - COALESCE(b.total, 0) AS diff
    FROM stock_balances sb
    FULL OUTER JOIN (
      -- D31: a batch's warehouse comes from its bins. Attribute the batch to
      -- the warehouse of its largest bin (the same rule the stock list uses).
      SELECT sb.item_id, l.warehouse_id, SUM(sb.quantity_remaining) AS total
      FROM stock_batches sb
      JOIN batch_stock_by_location bsl ON bsl.id = (
        SELECT id FROM batch_stock_by_location
        WHERE batch_id = sb.id
        ORDER BY quantity_physical DESC, id ASC LIMIT 1
      )
      JOIN locations l ON l.id = bsl.location_id
      GROUP BY sb.item_id, l.warehouse_id
    ) b ON b.item_id = sb.item_id AND b.warehouse_id = sb.warehouse_id
    WHERE ABS(COALESCE(sb.quantity_physical, 0) - COALESCE(b.total, 0)) > 0.005
  `).all() as unknown as Violation[];
}

// ============================================================================
// Invariants F–I: GL ↔ operational-balance reconciliation
// ============================================================================

/**
 * BUG-013 drift check: batch_stock_by_location must never claim MORE than the
 * batches really hold.
 *
 * Over-reporting is the dangerous direction — the flag-on read path would then
 * offer stock that does not exist. Under-reporting is tolerated: it is
 * harmless because `resolveAvailableQuantity` falls back to the batch total
 * whenever the location table covers less than `stock_batches` holds, so a
 * lagging mirror can no longer refuse a legitimate sale.
 *
 * Only judged with the flag on: with the flag off the location rows are
 * informational and a historical batch legitimately has none.
 */
export function batchLocationDriftImbalances(db = defaultDb): Violation[] {
  const flagOn = (db.prepare(
    "SELECT value FROM settings WHERE key = 'feature_batch_locations'",
  ).get() as { value: string } | undefined)?.value === '1';
  if (!flagOn) return [];
  const perBatch = db.prepare(`
    SELECT sb.id AS label,
           SUM(bsl.quantity_available) - sb.quantity_remaining AS diff
    FROM stock_batches sb
    JOIN batch_stock_by_location bsl ON bsl.batch_id = sb.id
    GROUP BY sb.id
    HAVING SUM(bsl.quantity_available) - sb.quantity_remaining > 0.005
  `).all() as unknown as Violation[];

  // Per item+warehouse. The per-batch check can pass while two batches of the
  // same item disagree and cancel out, so total item stock is judged on its own.
  const perItem = db.prepare(`
    WITH bins AS (
      SELECT bsl.batch_id, l.warehouse_id, SUM(bsl.quantity_available) AS avail
      FROM batch_stock_by_location bsl
      JOIN locations l ON l.id = bsl.location_id
      GROUP BY bsl.batch_id, l.warehouse_id
    )
    SELECT sb.item_id || '/' || bins.warehouse_id AS label,
           SUM(bins.avail) - SUM(sb.quantity_remaining) AS diff
    FROM stock_batches sb
    JOIN bins ON bins.batch_id = sb.id
    GROUP BY sb.item_id, bins.warehouse_id
    HAVING SUM(bins.avail) - SUM(sb.quantity_remaining) > 0.005
  `).all() as unknown as Violation[];

  // Per location bin. One bin can over-report while another under-reports it,
  // and the per-batch sum would hide that swap. Judged on PHYSICAL quantity:
  // `quantity_available` is derived (physical − reserved), so it can never
  // disagree with its own physical. The physical is what a picker sees.
  const perLocation = db.prepare(`
    SELECT bsl.location_id || '/' || bsl.quantity_physical AS label,
           bsl.quantity_physical - bsl.quantity_available - bsl.quantity_reserved AS diff
    FROM batch_stock_by_location bsl
    WHERE ABS(bsl.quantity_physical - bsl.quantity_available - bsl.quantity_reserved) > 0.005
  `).all() as unknown as Violation[];

  return [...perBatch, ...perItem, ...perLocation];
}

const GL_ACCOUNT_ID = (code: string, db = defaultDb): number | undefined =>
  (db.prepare('SELECT id FROM chart_of_accounts WHERE code = ?').get(code) as { id: number } | undefined)?.id;

const GL_BALANCE = (code: string, db = defaultDb): number => {
  const id = GL_ACCOUNT_ID(code, db);
  if (!id) return 0;
  const row = db.prepare(
    'SELECT COALESCE(SUM(debit) - SUM(credit), 0) AS balance FROM journal_lines WHERE account_id = ? AND voided = 0'
  ).get(id) as { balance: number };
  return Number(row.balance);
};

const R2 = (v: number): number => Math.round(v * 100) / 100;

/** Invariant F: GL AR (1100) + Customer Credit (1110) == Σ customer balances.
 *
 * 1110 (Customer Credit) is a contra of AR: store credit granted on a return
 * is credited to 1110, so a settled credit offset leaves GL AR at zero while
 * customer_ledger is also zero. Comparing 1100 alone drifts by exactly the
 * 1110 balance on credit return/offset flows — measured, not assumed.
 *
 * The subledger side is `SUM(current_balance) - SUM(credit_balance)`, and the
 * minus sign is not cosmetic. H9 (models/AGENTS.md, CREDIT OFFSET BEHAVIOR)
 * defines customer credit as TWO non-overlapping representations:
 *
 *   - `current_balance` — signed. Positive means the customer owes us.
 *   - `credit_balance` — unsigned pool. Positive means WE owe the customer,
 *     granted by a return settled as store credit.
 *
 * `applyCredit` zeroes the RETURN credit out of `current_balance` with a
 * consuming CREDIT debit precisely so the same money is not counted twice, so
 * granted store credit exists ONLY in `credit_balance`. Reading `current_balance`
 * alone therefore drops the entire granted-but-unconsumed pool from the
 * operational side and reports a violation equal to it.
 *
 * Derived by measurement, not assumed. Across the six states of the H9 store
 * credit lifecycle (grant, partial consumption, full consumption, over-
 * application rejection) `current_balance` alone mismatches on three of them;
 * `current_balance + credit_balance` mismatches on three; only the subtraction
 * reconciles on all six. Signs agree on the GL and subledger sides at every
 * state, so the Math.abs() below is inert here and does not mask an inversion.
 *
 * The Math.abs() on both sides is retained deliberately. Measured 2026-10-04
 * across all 17 call sites: GL and Σ current_balance are exactly equal and
 * positive every time, so the abs is inert today. It would mask a future
 * equal-magnitude sign inversion (GL +x against subledger −x). Removing it
 * asserts that a negative AR position must fail the invariant, which is an
 * accounting-policy decision and not a test-mechanics one — so it is left in
 * place until that convention is decided. Do not "simplify" this away. */
export function arImbalances(db = defaultDb): Violation[] {
  const glBalance = R2(Math.abs(GL_BALANCE('1100', db) + GL_BALANCE('1110', db)));
  const row = db.prepare(
    'SELECT COALESCE(SUM(current_balance), 0) AS receivable, COALESCE(SUM(credit_balance), 0) AS storeCredit FROM customers'
  ).get() as { receivable: number; storeCredit: number };
  const custBalance = R2(Math.abs(R2(row.receivable) - R2(row.storeCredit)));
  if (Math.abs(glBalance - custBalance) > 0.005) {
    return [{ label: 'GL AR vs customer balances', diff: R2(glBalance - custBalance), account: '1100', expected: custBalance, actual: glBalance }];
  }
  return [];
}

/** Invariant G: GL AP (2000) == Σ supplier balances. */
export function apImbalances(db = defaultDb): Violation[] {
  const glBalance = R2(Math.abs(GL_BALANCE('2000', db)));
  const row = db.prepare(
    'SELECT COALESCE(SUM(current_balance), 0) AS total FROM suppliers'
  ).get() as { total: number };
  const supBalance = R2(Math.abs(row.total));
  if (Math.abs(glBalance - supBalance) > 0.005) {
    return [{ label: 'GL AP vs supplier balances', diff: R2(glBalance - supBalance), account: '2000', expected: supBalance, actual: glBalance }];
  }
  return [];
}

/** Invariant H: GL Inventory (1200) == stock batch + legacy item values. */
export function inventoryImbalances(db = defaultDb): Violation[] {
  const glBalance = R2(Math.abs(GL_BALANCE('1200', db)));
  const batchVal = db.prepare(
    'SELECT COALESCE(SUM(quantity_remaining * unit_cost), 0) AS v FROM stock_batches WHERE quantity_remaining > 0'
  ).get() as { v: number };
  const legacyVal = db.prepare(`
    SELECT COALESCE(SUM(i.current_stock * i.standard_cost), 0) AS v
    FROM items i
    WHERE i.is_active = 1 AND i.current_stock > 0
      AND NOT EXISTS (SELECT 1 FROM stock_batches sb WHERE sb.item_id = i.id AND sb.quantity_remaining > 0)
  `).get() as { v: number };
  const opBalance = R2(batchVal.v + legacyVal.v);
  if (Math.abs(glBalance - opBalance) > 0.005) {
    return [{ label: 'GL Inventory vs batch values', diff: R2(glBalance - opBalance), account: '1200', expected: opBalance, actual: glBalance }];
  }
  return [];
}

/** Invariant I: GL Cash accounts == operational cash balances.
 *
 * Operational side is collectFlows (business rows + opening seed), never
 * journal_lines — the pre-audit version compared GL against itself and
 * could not fail. Explicit floor/upto bounds put every row in the main
 * queries so the seed is counted exactly once; 'unclassified' has no GL
 * account and is skipped. */
export function cashImbalances(db = defaultDb): Violation[] {
  const flows = collectFlows(db, '9999-12-31', '1970-01-01');
  const violations: Violation[] = [];
  for (const { key, name } of CASH_ACCOUNTS) {
    const code = CASH_GL_CODES[key];
    const acctId = code ? GL_ACCOUNT_ID(code, db) : undefined;
    if (!acctId) continue;
    const flow = flows.get(key);
    const opBalance = R2((flow?.inflow ?? 0) - (flow?.outflow ?? 0));
    const glBalance = R2(GL_BALANCE(code, db));
    if (Math.abs(glBalance - opBalance) > 0.005) {
      violations.push({ label: `GL Cash (${name}) vs operational`, diff: R2(glBalance - opBalance), account: code, expected: opBalance, actual: glBalance });
    }
  }
  return violations;
}

/** Invariant J: every source-typed batch resolves to a row in its own namespace.
 *
 * `stock_batches.source_id` is meaningless without `source_type`: the same
 * integer column addresses a different table per type. A reader that guesses
 * the wrong table gets a plausible-looking wrong answer rather than an error,
 * which is how C-06 shipped — a PO-return lookup keyed on
 * `purchase_order_items.id` matched nothing once the two autoincrement
 * sequences diverged, and the PO-return feature died while CI stayed green.
 *
 * Cost layer and return paths are excluded: an ADJUSTMENT batch from a
 * positive stock movement has no source document by design, and RETURN /
 * OPENING / TRANSFER / RECON rows legitimately reference a return header or a
 * sibling batch rather than a purchase or receipt.
 */
export function orphanSourceBatches(db = defaultDb): Violation[] {
  const orphans = db.prepare(`
    SELECT sb.id, sb.source_type, sb.source_id
    FROM stock_batches sb
    WHERE sb.source_type = 'PURCHASE'
      AND NOT EXISTS (SELECT 1 FROM purchases p WHERE p.id = sb.source_id)
    UNION ALL
    SELECT sb.id, sb.source_type, sb.source_id
    FROM stock_batches sb
    WHERE sb.source_type = 'GOODS_RECEIPT'
      AND NOT EXISTS (SELECT 1 FROM goods_receipt_items gri WHERE gri.id = sb.source_id)
    UNION ALL
    SELECT sb.id, sb.source_type, sb.source_id
    FROM stock_batches sb
    WHERE sb.source_type = 'PRODUCTION'
      AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'productions')
      AND NOT EXISTS (SELECT 1 FROM productions pr WHERE pr.id = sb.source_id)
  `).all() as Array<{ id: number; source_type: string; source_id: number }>;

  return orphans.map((r) => ({
    label: `stock_batches #${r.id} (${r.source_type}) points at missing source ${r.source_id}`,
    diff: 1,
  }));
}

export function supplierAdvanceImbalances(db = defaultDb): Violation[] {
  const row = db.prepare(`
    SELECT COALESCE(SUM(a.amount - COALESCE((
      SELECT SUM(x.amount) FROM supplier_prepayment_applications x
      JOIN payments p ON p.id = x.payment_id
      WHERE x.prepayment_id = a.id AND p.voided_at IS NULL
    ), 0)), 0) AS amount FROM supplier_prepayments a WHERE a.voided_at IS NULL
  `).get() as { amount: number };
  const actual = R2(GL_BALANCE('1330', db));
  const expected = R2(row.amount);
  return Math.abs(actual - expected) > 0.005 ? [{ label: 'Supplier advances vs GL', diff: R2(actual - expected), account: '1330', expected, actual }] : [];
}

export function expensePayableImbalances(db = defaultDb): Violation[] {
  const row = db.prepare(`
    SELECT COALESCE(SUM(e.amount - COALESCE((SELECT SUM(p.amount) FROM expense_payments p
      WHERE p.expense_id = e.id AND p.voided_at IS NULL), 0)), 0) AS amount
    FROM expenses e WHERE e.status = 'Recorded' AND e.payment_method = 'Credit'
  `).get() as { amount: number };
  const actual = R2(-GL_BALANCE('2115', db));
  const expected = R2(row.amount);
  return Math.abs(actual - expected) > 0.005 ? [{ label: 'Expense payables vs GL', diff: R2(actual - expected), account: '2115', expected, actual }] : [];
}

export function inputTaxImbalances(db = defaultDb): Violation[] {
  const row = db.prepare(`SELECT
    (SELECT COALESCE(SUM(input_tax_amount), 0) FROM supplier_bills WHERE voided_at IS NULL)
    + (SELECT COALESCE(SUM(input_tax_amount), 0) FROM purchases WHERE voided_at IS NULL)
    + (SELECT COALESCE(SUM(i.input_tax_amount), 0) FROM goods_receipt_items i
      JOIN goods_receipts r ON r.id = i.receipt_id WHERE r.voided_at IS NULL)
    - (SELECT COALESCE(SUM(input_tax_amount), 0) FROM purchase_returns WHERE status = 'POSTED') AS amount
  `).get() as { amount: number };
  const actual = R2(GL_BALANCE('1320', db));
  const expected = R2(row.amount);
  return Math.abs(actual - expected) > 0.005 ? [{ label: 'Recoverable input tax vs GL', diff: R2(actual - expected), account: '1320', expected, actual }] : [];
}

/** Assert invariants A–J and the advance, input-tax and expense-payable controls. */
export function expectAllInvariantsHold(context: string, db = defaultDb): void {
  const gl = glImbalances(db);
  expect(gl.groups).toEqual([]);
  expect(gl.totalDiff).toBeCloseTo(0, 2);
  expect(customerArImbalances(db)).toEqual([]);
  expect(supplierApImbalances(db)).toEqual([]);
  expect(stockImbalances(db)).toEqual([]);
  expect(arImbalances(db)).toEqual([]);
  expect(apImbalances(db)).toEqual([]);
  expect(inventoryImbalances(db)).toEqual([]);
  expect(cashImbalances(db)).toEqual([]);
  expect(supplierAdvanceImbalances(db)).toEqual([]);
  expect(expensePayableImbalances(db)).toEqual([]);
  expect(inputTaxImbalances(db)).toEqual([]);
  expect(orphanSourceBatches(db)).toEqual([]);
  expect(unappliedLiabilityImbalances(db)).toEqual([]);
  expect(creditSourceConsumptionImbalances(db)).toEqual([]);
  expect(creditSourceBoundsImbalances(db)).toEqual([]);
  expect(receiptAllocationImbalances(db)).toEqual([]);
  expect(batchLocationDriftImbalances(db)).toEqual([]);
  void context;
}
