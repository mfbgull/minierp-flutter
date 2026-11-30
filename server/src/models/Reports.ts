import Database from 'better-sqlite3';
import AccountingService from '../services/accountingService';
import { CASH_ACCOUNTS, getCashAccountTotals, collectFlows, normalizeCashMethod } from '../services/cashService';
import { netRevenueSum, NET_REVENUE_STATUS, AR_OUTSTANDING, ACTIVE_EXPENSE_STATUS, cogsForPeriod } from '../utils/reportSql';
import { SqlParam } from '../utils/sqlTypes';
import { computeARAging, HISTORICAL_RECEIVABLES_CTE } from './arAging';
import { roundCurrency } from '../utils/currency';

function getARAgingReport(asOfDate: string, db: Database.Database) {
  return computeARAging(asOfDate, db);
}

// Moved from reportsController
function getCustomerStatements(db: Database.Database, customerId: number, startDate?: string, endDate?: string) {
  // reporting-search-remediation (report-query-integrity): rebuilt from
  // customer_ledger so statements actually foot. The old version summed
  // invoice header columns with two different join semantics — a date
  // filter on a selected customer landed in WHERE and annihilated the
  // LEFT JOIN (customers with no in-range invoices vanished), and
  // opening_balance was never folded into closing_balance.
  //
  // Now: opening = Σ(debit − credit) before the period; debits/credits =
  // ledger movement inside the period; closing = opening + debits − credits.
  // Date predicates live inside conditional aggregates, so childless
  // customers always survive the LEFT JOIN.
  const from = startDate && endDate ? startDate : '0001-01-01';
  const to = startDate && endDate ? endDate : '9999-12-31';

  const rows = db.prepare(`
    SELECT c.id as customer_id, c.customer_name, c.customer_code,
      COALESCE(SUM(CASE WHEN cl.transaction_date < :from THEN cl.debit - cl.credit ELSE 0 END), 0) as opening_balance,
      COALESCE(SUM(CASE WHEN cl.transaction_date BETWEEN :from AND :to THEN cl.debit ELSE 0 END), 0) as total_debits,
      COALESCE(SUM(CASE WHEN cl.transaction_date BETWEEN :from AND :to THEN cl.credit ELSE 0 END), 0) as total_credits,
      COUNT(CASE WHEN cl.transaction_type = 'INVOICE' AND cl.transaction_date BETWEEN :from AND :to THEN 1 END) as invoice_count,
      MAX(CASE WHEN cl.transaction_type = 'INVOICE' AND cl.transaction_date BETWEEN :from AND :to THEN cl.transaction_date END) as last_invoice_date
    FROM customers c
    LEFT JOIN customer_ledger cl ON cl.customer_id = c.id
    ${customerId ? 'WHERE c.id = :customerId' : ''}
    GROUP BY c.id ORDER BY c.customer_name
  `).all({
    from,
    to,
    ...(customerId ? { customerId } : {}),
  }) as Array<{
    customer_id: number;
    customer_name: string;
    customer_code: string;
    opening_balance: number;
    total_debits: number;
    total_credits: number;
    invoice_count: number;
    last_invoice_date: string | null;
  }>;

  const r2 = (v: number): number => Math.round(v * 100) / 100;
  const statements = rows.map((row) => {
    const closing = r2(row.opening_balance + row.total_debits - row.total_credits);
    return {
      customer_id: row.customer_id,
      customer_name: row.customer_name,
      customer_code: row.customer_code,
      opening_balance: r2(row.opening_balance),
      total_debits: r2(row.total_debits),
      total_credits: r2(row.total_credits),
      closing_balance: closing,
      invoice_count: row.invoice_count,
      total_amount: r2(row.total_debits),
      paid_amount: r2(row.total_credits),
      balance: closing,
      last_invoice_date: row.last_invoice_date,
    };
  });

  return { statements };
}

// Moved from reportsController
function getTopDebtors(db: Database.Database, limit: number = 10, asOfDate?: string) {
  const dateFilter = asOfDate ? ` AND i.invoice_date <= ?` : ``;
  const params: SqlParam[] = [limit];
  if (asOfDate) params.unshift(asOfDate);
  const rows = db.prepare(`${HISTORICAL_RECEIVABLES_CTE}
    SELECT c.customer_name, c.customer_code, SUM(i.balance_amount) as total_outstanding,
      SUM(i.balance_amount) as outstanding_balance,
      SUM(i.total_amount) as total_invoiced,
      COUNT(i.id) as invoice_count
    FROM historical i JOIN customers c ON i.customer_id = c.id
    WHERE ${AR_OUTSTANDING('i')}${dateFilter}
    GROUP BY i.customer_id ORDER BY total_outstanding DESC LIMIT ?
  `).all({ asOf: asOfDate ?? '9999-12-31' }, ...params);
  return rows;
}

// Moved from reportsController
function getDSOMetric(db: Database.Database, startDateStr: string, endDateStr: string) {
  const days = Math.max(1, Math.ceil((new Date(endDateStr).getTime() - new Date(startDateStr).getTime()) / (1000 * 60 * 60 * 24)));

  const avgReceivables = db.prepare(`
    SELECT AVG(balance_amount) as avg_balance FROM invoices WHERE ${AR_OUTSTANDING()} AND invoice_date BETWEEN ? AND ?
  `).get(startDateStr, endDateStr) as { avg_balance: number };

  const totalCreditSales = db.prepare(`SELECT ${netRevenueSum()} as total FROM invoices WHERE invoice_date BETWEEN ? AND ? AND ${NET_REVENUE_STATUS()}`).get(startDateStr, endDateStr) as { total: number };
  const dso = totalCreditSales.total > 0 ? (avgReceivables.avg_balance / totalCreditSales.total) * days : 0;
  const totalSales = totalCreditSales.total;
  const totalAR = avgReceivables.avg_balance;
  const avgInvoiceValue = totalCreditSales.total > 0 ? totalCreditSales.total / (db.prepare(`SELECT COUNT(*) as count FROM invoices WHERE invoice_date BETWEEN ? AND ?`).get(startDateStr, endDateStr) as { count: number }).count : 0;

  return { dso, avgReceivables: avgReceivables.avg_balance, totalCreditSales: totalCreditSales.total, totalSales, totalAR, avgInvoiceValue, period: { startDate: startDateStr, endDate: endDateStr } };
}

// Moved from reportsController
function getReceivablesSummary(db: Database.Database, asOfDate: string = new Date().toISOString().split('T')[0]) {
  // CRITICAL-2 fix: previously the function returned a synthetic row
  // built from a single SELECT with case-by-status SUMs, then mapped
  // those status sums to bucket fields (0-30, 31-60, ...) under
  // misleading names. As a result, total_1_30 was actually the
  // "Partially Paid" outstanding total, total_over_90 was the
  // "Overdue" outstanding total, and the 31-60 and 61-90 buckets were
  // hard-coded to 0. AR aging was essentially random.
  //
  // New behavior: compute aging buckets from each invoice's due_date
  // relative to the asOfDate parameter (which is now actually used as
  // a filter), classifying the invoice's current balance_amount into
  // one of 0-30, 31-60, 61-90, or 90+ days overdue. The "current"
  // bucket captures invoices not yet past due.
  //
  // The status breakdown is preserved as a separate, correctly-labeled
  // object. Status and age are independent: an invoice can be
  // "Partially Paid" AND 45 days past due, for example.

  // The bucket math is done in SQL via julianday() so we don't have to
  // pull every invoice row into Node. The CASE expression puts the
  // invoice's balance into exactly one of the five buckets.
  const result = db.prepare(`${HISTORICAL_RECEIVABLES_CTE}
    SELECT
      COUNT(*) as total_invoices,
      COALESCE(SUM(balance_amount), 0) as total_outstanding,
      COALESCE(SUM(paid_amount), 0) as total_paid,
      COALESCE(SUM(adjusted_amount), 0) as total_adjusted,
      COALESCE(SUM(paid_amount + adjusted_amount), 0) as total_settled,
      COALESCE(SUM(total_amount), 0) as total_invoiced,

      -- Buckets: days past due = asOfDate - due_date. Negative or zero
      -- (not yet due) goes into "current". > 90 goes into "over_90".
      -- A NULL due_date is "not yet due" — it has no known maturity, so it
      -- cannot be aged. It belongs in current_amount so the buckets foot to
      -- total_outstanding; assigning it to nothing made the aging fail to
      -- foot by exactly that balance (audit ACCT-004).
      COALESCE(SUM(CASE
        WHEN due_date IS NULL THEN balance_amount
        WHEN julianday(?) - julianday(due_date) <= 0 THEN balance_amount
        ELSE 0
      END), 0) as current_amount,

      COALESCE(SUM(CASE
        WHEN due_date IS NULL THEN 0
        WHEN julianday(?) - julianday(due_date) BETWEEN 1 AND 30 THEN balance_amount
        ELSE 0
      END), 0) as bucket_1_30,

      COALESCE(SUM(CASE
        WHEN due_date IS NULL THEN 0
        WHEN julianday(?) - julianday(due_date) BETWEEN 31 AND 60 THEN balance_amount
        ELSE 0
      END), 0) as bucket_31_60,

      COALESCE(SUM(CASE
        WHEN due_date IS NULL THEN 0
        WHEN julianday(?) - julianday(due_date) BETWEEN 61 AND 90 THEN balance_amount
        ELSE 0
      END), 0) as bucket_61_90,

      COALESCE(SUM(CASE
        WHEN due_date IS NULL THEN 0
        WHEN julianday(?) - julianday(due_date) > 90 THEN balance_amount
        ELSE 0
      END), 0) as bucket_over_90,

      -- Per-status counts and totals, keyed on the single merged status
      -- column so every invoice lands in exactly one bucket (H4: return
      -- status and payment status must not double-count).
      COALESCE(SUM(CASE WHEN status = 'Unpaid' THEN balance_amount ELSE 0 END), 0) as unpaid_amount,
      COALESCE(SUM(CASE WHEN status = 'Partially Paid' THEN balance_amount ELSE 0 END), 0) as partially_paid_amount,
      COALESCE(SUM(CASE WHEN status = 'Overdue' THEN balance_amount ELSE 0 END), 0) as overdue_amount,
      COALESCE(SUM(CASE WHEN status = 'Sent' THEN balance_amount ELSE 0 END), 0) as sent_amount,
      COALESCE(SUM(CASE WHEN status = 'Partially Returned' THEN balance_amount ELSE 0 END), 0) as partially_returned_amount,
      COALESCE(SUM(CASE WHEN status = 'Returned' THEN balance_amount ELSE 0 END), 0) as returned_amount,
      COUNT(CASE WHEN status = 'Unpaid' THEN 1 END) as unpaid_count,
      COUNT(CASE WHEN status = 'Partially Paid' THEN 1 END) as partial_count,
      COUNT(CASE WHEN status = 'Overdue' THEN 1 END) as overdue_count,
      COUNT(CASE WHEN status = 'Sent' THEN 1 END) as sent_count,
      COUNT(CASE WHEN status = 'Partially Returned' THEN 1 END) as partially_returned_count,
      COUNT(CASE WHEN status = 'Returned' THEN 1 END) as returned_count
    FROM historical
    WHERE ${AR_OUTSTANDING()}
      AND invoice_date <= ?
  `).get(
    { asOf: asOfDate },
    asOfDate, asOfDate, asOfDate, asOfDate, asOfDate,
    asOfDate
  ) as {
    total_invoices: number;
    total_outstanding: number;
    total_paid: number;
    total_adjusted: number;
    total_settled: number;
    total_invoiced: number;
    current_amount: number;
    bucket_1_30: number;
    bucket_31_60: number;
    bucket_61_90: number;
    bucket_over_90: number;
    unpaid_amount: number;
    partially_paid_amount: number;
    overdue_amount: number;
    sent_amount: number;
    partially_returned_amount: number;
    returned_amount: number;
    unpaid_count: number;
    partial_count: number;
    overdue_count: number;
    sent_count: number;
    partially_returned_count: number;
    returned_count: number;
  };

  return {
    asOfDate,
    total_invoices: result.total_invoices,
    total_outstanding: result.total_outstanding,
    total_paid: result.total_paid,
    total_adjusted: result.total_adjusted,
    total_settled: result.total_settled,
    total_invoiced: result.total_invoiced,
    // Aging buckets. Field names match the previous API so the
    // frontend doesn't need to change, but the values are now correct.
    total_current: result.current_amount,
    total_1_30: result.bucket_1_30,
    total_31_60: result.bucket_31_60,
    total_61_90: result.bucket_61_90,
    total_over_90: result.bucket_over_90,
    // Status breakdown, extended (not renamed) for H4 — returned-state
    // invoices with a live outstanding get their own bucket.
    statusBreakdown: {
      unpaid: { count: result.unpaid_count, amount: result.unpaid_amount },
      partiallyPaid: { count: result.partial_count, amount: result.partially_paid_amount },
      overdue: { count: result.overdue_count, amount: result.overdue_amount },
      sent: { count: result.sent_count, amount: result.sent_amount },
      partiallyReturned: { count: result.partially_returned_count, amount: result.partially_returned_amount },
      returned: { count: result.returned_count, amount: result.returned_amount },
    },
  };
}

// Moved from reportsController
function getBatchTraceability(db: Database.Database, itemId: number) {
  const item = db.prepare('SELECT id, item_code, item_name, unit_of_measure FROM items WHERE id = ?').get(itemId);
  if (!item) return null;

  // Fetch all batches for this item with sold/remaining quantities
  const batches = db.prepare(`
    SELECT
      sb.id,
      sb.batch_no,
      sb.item_id,
      l.warehouse_id,
      w.warehouse_name,
      sb.source_type,
      sb.source_id,
      sb.quantity_original,
      sb.quantity_remaining,
      sb.unit_cost,
      sb.received_date,
      (sb.quantity_original - sb.quantity_remaining) as quantity_sold
    FROM stock_batches sb
    -- D31: the batch's warehouse is the location of its largest bin.
    LEFT JOIN batch_stock_by_location bsl ON bsl.id = (
      SELECT id FROM batch_stock_by_location WHERE batch_id = sb.id AND quantity_physical > 0
      ORDER BY quantity_physical DESC, id ASC LIMIT 1)
    LEFT JOIN locations l ON l.id = bsl.location_id
    LEFT JOIN warehouses w ON w.id = l.warehouse_id
    WHERE sb.item_id = ?
    ORDER BY sb.received_date DESC
  `).all(itemId) as Array<{
    id: number; batch_no: string; item_id: number; warehouse_id: number;
    warehouse_name: string; source_type: string; source_id: number;
    quantity_original: number; quantity_remaining: number; unit_cost: number;
    received_date: string; quantity_sold: number;
  }>;

  // Summary
  const totalOriginal = batches.reduce((s, b) => s + b.quantity_original, 0);
  const totalRemaining = batches.reduce((s, b) => s + b.quantity_remaining, 0);
  const totalSold = batches.reduce((s, b) => s + b.quantity_sold, 0);
  const activeBatches = batches.filter(b => b.quantity_remaining > 0).length;

  return {
    item,
    batches,
    summary: {
      totalBatches: batches.length,
      activeBatches,
      totalOriginal,
      totalSold,
      totalRemaining,
    }
  };
}

// PAY-07 (task 5.1): both AP reports are rebuilt on supplier_ledger — the
// audited single source that already reconciles. The previous SQL queried
// purchase_orders columns that do not exist (balance_amount, due_date,
// total_cost) and 500'd on every call. Outstanding = non-voided debits
// (PURCHASE / PURCHASE_ORDER / DEBIT_ADJ rows) minus credits, aged by the
// debit document dates. Covers direct purchases and POs automatically.

interface APAgingBucket {
  supplier_id: number;
  supplier_name: string;
  supplier_code: string | null;
  total_outstanding: number;
  current_amount: number;
  days_1_30: number;
  days_31_60: number;
  days_61_90: number;
  days_over_90: number;
}

function emptyAPBucket(row: { supplier_id: number; supplier_name: string; supplier_code: string | null }): APAgingBucket {
  return {
    supplier_id: row.supplier_id,
    supplier_name: row.supplier_name,
    supplier_code: row.supplier_code,
    total_outstanding: 0, current_amount: 0, days_1_30: 0,
    days_31_60: 0, days_61_90: 0, days_over_90: 0,
  };
}

function applyTargetedAdjustment(outstanding: number, target: string | null, credits: Map<string, number>): number {
  if (!target) return outstanding;
  const available = credits.get(target) ?? 0;
  const applied = Math.min(outstanding, available);
  credits.set(target, available - applied);
  return outstanding - applied;
}

function applySupplierCredit(outstanding: number, supplierId: number, credits: Map<number, number>): number {
  const available = credits.get(supplierId) ?? 0;
  if (available <= 0) return outstanding;
  const applied = Math.min(available, outstanding);
  credits.set(supplierId, available - applied);
  return outstanding - applied;
}

function addToAPBucket(bucket: APAgingBucket, ageDays: number, outstanding: number): void {
  bucket.total_outstanding += outstanding;
  if (ageDays <= 0) bucket.current_amount += outstanding;
  else if (ageDays <= 30) bucket.days_1_30 += outstanding;
  else if (ageDays <= 60) bucket.days_31_60 += outstanding;
  else if (ageDays <= 90) bucket.days_61_90 += outstanding;
  else bucket.days_over_90 += outstanding;
}

function computeAPAging(asOfDate: string, db: Database.Database): APAgingBucket[] {
  // One exclusion rule on both sides of the net, matching invariant D and
  // SupplierLedger.rebuildBalances: a reversal row carries `reversed_by`
  // pointing at the original, and the original is marked voided. Counting the
  // reversal while the original's debit is already excluded charges the void
  // twice — a voided purchase made AP negative (audit PUR-002).
  //
  // The as-of filter applies to both sides too. Without it on the credit side a
  // credit dated after the as-of date silently reduces an earlier figure
  // (audit PUR-006).
  const debitRows = db.prepare(`
    SELECT sl.supplier_id, sl.transaction_date, sl.debit,
      COALESCE(s.supplier_name, '') AS supplier_name,
      s.supplier_code,
      CASE WHEN purchase.id IS NOT NULL THEN 'purchase:' || purchase.id
        WHEN receipt.po_id IS NOT NULL THEN 'purchase_order:' || receipt.po_id
        WHEN bill.id IS NOT NULL THEN 'supplier_bill:' || bill.id END AS adjustment_target
    FROM supplier_ledger sl
    JOIN suppliers s ON s.id = sl.supplier_id
    LEFT JOIN purchases purchase ON sl.transaction_type = 'PURCHASE'
      AND purchase.purchase_no = sl.reference_no AND purchase.supplier_id = sl.supplier_id
    LEFT JOIN goods_receipts receipt ON sl.transaction_type = 'GOODS_RECEIPT'
      AND receipt.receipt_no = sl.reference_no
    LEFT JOIN supplier_bills bill ON sl.transaction_type = 'SUPPLIER_BILL'
      AND sl.reference_no = 'BILL-' || bill.id AND bill.supplier_id = sl.supplier_id
    WHERE sl.voided = 0 AND sl.reversed_by IS NULL AND sl.debit > 0
      AND sl.transaction_type NOT IN ('PARTY_ADJUSTMENT', 'REVERSAL:PARTY_ADJUSTMENT')
      AND sl.transaction_date <= ?
    ORDER BY sl.supplier_id, sl.transaction_date ASC, sl.id ASC
  `).all(asOfDate) as Array<{
    supplier_id: number; transaction_date: string;
    debit: number; supplier_name: string; supplier_code: string | null;
    adjustment_target: string | null;
  }>;

  const creditTotals = new Map<number, number>();
  const creditRows = db.prepare(`
    SELECT supplier_id, SUM(credit) AS credit FROM supplier_ledger
    WHERE voided = 0 AND reversed_by IS NULL AND credit > 0
      AND transaction_type NOT IN ('PARTY_ADJUSTMENT', 'REVERSAL:PARTY_ADJUSTMENT')
      AND transaction_date <= ?
    GROUP BY supplier_id
  `).all(asOfDate) as Array<{ supplier_id: number; credit: number }>;
  for (const r of creditRows) creditTotals.set(r.supplier_id, Number(r.credit));
  const adjustmentCredits = db.prepare<[string, string], { target: string; amount: number }>(`
    SELECT CASE WHEN a.purchase_id IS NOT NULL THEN 'purchase:' || a.purchase_id
      WHEN a.purchase_order_id IS NOT NULL THEN 'purchase_order:' || a.purchase_order_id
      ELSE 'supplier_bill:' || a.bill_id END AS target, SUM(a.amount) AS amount
    FROM party_adjustment_payables a JOIN party_adjustments p ON p.id = a.adjustment_id
    WHERE p.adjustment_date <= ? AND (p.reversal_date IS NULL OR p.reversal_date > ?)
    GROUP BY target
  `).all(asOfDate, asOfDate);
  const targetedCredits = new Map(adjustmentCredits.map(row => [row.target, row.amount]));

  const buckets = new Map<number, APAgingBucket>();
  for (const row of debitRows) {
    const bucket = buckets.get(row.supplier_id) ?? emptyAPBucket(row);
    buckets.set(row.supplier_id, bucket);
    let outstanding = applyTargetedAdjustment(Number(row.debit), row.adjustment_target, targetedCredits);
    // Net credits FIFO against the oldest debits first.
    outstanding = applySupplierCredit(outstanding, row.supplier_id, creditTotals);
    if (outstanding <= 0.005) continue; // fully offset — not outstanding

    const ageDays = Math.floor(
      (new Date(asOfDate).getTime() - new Date(row.transaction_date).getTime()) / 86400000
    );
    addToAPBucket(bucket, ageDays, outstanding);
  }

  return [...buckets.values()]
    .filter((b) => b.total_outstanding > 0.005)
    .sort((a, b) => b.total_outstanding - a.total_outstanding);
}

function getAPAgingReport(asOfDate: string, db: Database.Database) {
  const agingBuckets = computeAPAging(asOfDate, db);
  const summary = {
    totalPayables: agingBuckets.reduce((sum, b) => sum + b.total_outstanding, 0),
    current_amount: agingBuckets.reduce((sum, b) => sum + b.current_amount, 0),
    total_1_30: agingBuckets.reduce((sum, b) => sum + b.days_1_30, 0),
    total_31_60: agingBuckets.reduce((sum, b) => sum + b.days_31_60, 0),
    total_61_90: agingBuckets.reduce((sum, b) => sum + b.days_61_90, 0),
    total_over_90: agingBuckets.reduce((sum, b) => sum + b.days_over_90, 0),
  };
  return { asOfDate, basis: 'supplier_ledger', agingBuckets, summary };
}

function getProfitLossReport(startDate: string, endDate: string, db: Database.Database) {
  const round2 = (v: number): number => Math.round(v * 100) / 100;
  // MAJOR-3 audit note: the original P&L formula here is correct
  //   gross_profit = revenue - cogs
  //   net_profit   = gross_profit - expenses
  // (verified against the current code). The only fix needed was
  // excluding Cancelled invoices from revenue. Note that historical
  // SALE stock_movements may have unit_cost = sale_price (see MAJOR-6
  // in the audit), so COGS will be slightly off until that flow is
  // also fixed; the SQL itself is correct.
  // TASK 34: revenue, COGS and operating expenses are now read from
  // journal_lines through the accounting service, the same authoritative
  // store the trial balance and balance sheet use — so the income
  // statement and the balance sheet cannot disagree by construction.
  // 4100 Sales Returns is debit-normal contra revenue, so net revenue is
  // credits minus debits across 4000 + 4100.
  const plAccounts = db.prepare(
    `SELECT code, type FROM chart_of_accounts WHERE type IN ('revenue', 'expense')`
  ).all() as Array<{ code: string; type: string }>;
  const revenueMovement = AccountingService.getPeriodMovement(db, {
    accountCodes: plAccounts.filter(a => a.type === 'revenue').map(a => a.code), startDate, endDate,
  });
  const cogsMovement = AccountingService.getPeriodMovement(db, {
    accountCodes: ['5000'], startDate, endDate,
  });
  // Every expense account except COGS (6000, 6100, 7000-7200, custom...).
  const opexMovement = AccountingService.getPeriodMovement(db, {
    accountCodes: plAccounts.filter(a => a.type === 'expense' && a.code !== '5000').map(a => a.code), startDate, endDate,
  });

  const revenue = { total: round2(revenueMovement.total_credit - revenueMovement.total_debit) };
  const cogs = { total: round2(cogsMovement.total_debit - cogsMovement.total_credit) };

  // The per-category split has no dimension in the GL (6000 postings carry
  // only a description), so the breakdown stays operational while the
  // authoritative total comes from the journal. glAuthority.test.ts fails
  // if the two ever diverge.
  const expenses = db.prepare(`SELECT expense_category, SUM(amount) AS total FROM (
    SELECT expense_category, amount FROM expenses
    WHERE ${ACTIVE_EXPENSE_STATUS()} AND expense_date BETWEEN ? AND ?
    UNION ALL
    SELECT 'Supplier bills', net_amount FROM supplier_bills
    WHERE voided_at IS NULL AND bill_date BETWEEN ? AND ?
  ) GROUP BY expense_category ORDER BY total DESC`).all(startDate, endDate, startDate, endDate) as Array<{ expense_category: string; total: number }>;

  const totalExpenses = round2(opexMovement.total_debit - opexMovement.total_credit);
  const otherAccounts = db.prepare(`SELECT a.code,a.name,ROUND(SUM(j.debit-j.credit),2) AS total
    FROM journal_lines j JOIN chart_of_accounts a ON a.id=j.account_id
    WHERE a.type='expense' AND a.code NOT IN ('5000','6000') AND j.voided=0 AND j.line_date BETWEEN ? AND ?
    GROUP BY a.id HAVING ABS(SUM(j.debit-j.credit))>0.005 ORDER BY a.code`).all(startDate, endDate) as Array<{ code: string; name: string; total: number }>;
  expenses.push(...otherAccounts.map(account => ({ expense_category: account.name, total: account.total })));
  const remainder = round2(totalExpenses - expenses.reduce((sum, expense) => sum + expense.total, 0));
  if (remainder !== 0) expenses.push({ expense_category: 'Other operating journal expenses', total: remainder });
  const grossProfit = revenue.total - cogs.total;
  const netProfit = grossProfit - totalExpenses;
  const grossProfitMargin = revenue.total > 0 ? (grossProfit / revenue.total) * 100 : 0;
  const netProfitMargin = revenue.total > 0 ? (netProfit / revenue.total) * 100 : 0;

  return { startDate, endDate, totalRevenue: revenue.total, totalCogs: cogs.total, grossProfit, expenses, totalExpenses, netProfit, grossProfitMargin, netProfitMargin };
}

function getBalanceSheet(asOfDate: string, db: Database.Database) {
  // reporting-search-remediation, TASK 34: the sheet is fully GL-derived.
  // Every section reads AccountingService.getAllAccountBalances — the same
  // journal_lines-only source the trial balance uses — so the two
  // statements report identical account balances by construction. The
  // income statement now reads the same store for revenue, COGS and
  // operating expenses, so the accounting identity holds across
  // statements too. With complete document posting
  // (migrations/backfillGlPreposting.ts) every flow hits both an
  // asset/liability and a revenue/expense/equity account, so
  // assets − liabilities == equity holds through the double-entry
  // identity rather than by coincidence between unrelated tables.
  const round2 = (v: number): number => Math.round(v * 100) / 100;
  const balances = AccountingService.getAllAccountBalances(db, asOfDate);
  const byCode = new Map(balances.map(b => [b.account_code, b]));
  const bal = (code: string): number => byCode.get(code)?.balance ?? 0;
  const CASH_CODES = ['1000', '1010', '1020', '1030', '1040'];

  // `balance` is signed on the account's OWN normal side. Re-sign to the
  // type's natural side so contra accounts (e.g. 1110 Customer Credit, a
  // credit-normal asset) reduce or add correctly instead of flipping sign.
  const NATURAL_SIDE: Record<string, 'debit' | 'credit'> = {
    asset: 'debit', expense: 'debit', liability: 'credit', equity: 'credit', revenue: 'credit',
  };
  const onTypeSide = (b: { type: string; normal_balance: string; balance: number }): number =>
    NATURAL_SIDE[b.type] === b.normal_balance ? b.balance : -b.balance;
  const sumType = (type: string): number =>
    round2(balances.filter(b => b.type === type).reduce((s, b) => s + onTypeSide(b), 0));

  // --- ASSETS ---
  const inventoryValue = bal('1200');
  const arTotal = bal('1100');
  const cashBalance = round2(CASH_CODES.reduce((s, c) => s + bal(c), 0));
  // Asset accounts outside the three display lines (custom accounts).
  const knownAssetCodes = new Set([...CASH_CODES, '1100', '1200']);
  const otherAssets = round2(
    balances.filter(b => b.type === 'asset' && !knownAssetCodes.has(b.account_code))
      .reduce((s, b) => s + onTypeSide(b), 0)
  );
  const totalAssets = sumType('asset');

  // --- LIABILITIES ---
  const apTotal = bal('2000');
  const taxPayable = bal('2100');
  const otherLiabilities = round2(
    balances.filter(b => b.type === 'liability' && !['2000', '2100'].includes(b.account_code))
      .reduce((s, b) => s + b.balance, 0)
  );
  const totalLiabilities = sumType('liability');

  // --- EQUITY ---
  // Revenue accounts are credit-normal except the contra-revenue Sales
  // Returns (4100, debit-normal), which reduces revenue.
  const revenueYtd = round2(
    balances.filter(b => b.type === 'revenue')
      .reduce((s, b) => s + (b.normal_balance === 'credit' ? b.balance : -b.balance), 0)
  );
  const cogsYtd = bal('5000');
  const expensesYtd = round2(sumType('expense') - cogsYtd);
  // Equity accounts are credit-normal except contra-equity Owner Drawings
  // (3300, debit-normal), which must REDUCE equity — same normal-balance
  // treatment as contra-revenue above. sumType('equity') would add the
  // drawings balance (already debit-positive) instead of subtracting it.
  const OWNER_CAPITAL_CODE = '3200';
  const OWNER_DRAWINGS_CODE = '3300';
  const ownerCapitalBal = bal(OWNER_CAPITAL_CODE);   // credit-normal ⇒ positive
  const ownerDrawingsBal = bal(OWNER_DRAWINGS_CODE); // debit-normal ⇒ positive when drawings exist
  const openingRetainedEarnings = round2(
    balances.filter(b => b.type === 'equity' && b.account_code !== OWNER_CAPITAL_CODE && b.account_code !== OWNER_DRAWINGS_CODE)
      .reduce((s, b) => s + (b.normal_balance === 'credit' ? b.balance : -b.balance), 0)
  );
  const netIncomeYtd = round2(revenueYtd - cogsYtd - expensesYtd);
  const equity = round2(openingRetainedEarnings + ownerCapitalBal - ownerDrawingsBal + netIncomeYtd);

  // --- ASSEMBLE ---
  const totalLiabAndEquity = round2(totalLiabilities + equity);
  const balanced = Math.abs(totalAssets - totalLiabAndEquity) < 0.01;

  return {
    asOfDate,
    assets: {
      inventory: round2(inventoryValue),
      accounts_receivable: round2(arTotal),
      cash: cashBalance,
      other: otherAssets,
      total: totalAssets
    },
    liabilities: {
      accounts_payable: round2(apTotal),
      tax_payable: round2(taxPayable),
      other: otherLiabilities,
      total: totalLiabilities
    },
    equity: {
      opening_retained_earnings: openingRetainedEarnings,
      owner_capital: round2(ownerCapitalBal),
      owner_drawings: round2(-ownerDrawingsBal), // negative = reduces equity
      net_income_ytd: netIncomeYtd,
      revenue_ytd: revenueYtd,
      cogs_ytd: round2(cogsYtd),
      expenses_ytd: expensesYtd,
      total: equity
    },
    totals: {
      total_assets: totalAssets,
      total_liabilities: totalLiabilities,
      total_equity: equity,
      total_liab_and_equity: totalLiabAndEquity,
      balanced
    }
  };
}

function getIncomeStatement(startDate: string, endDate: string, db: Database.Database) {
  // MAJOR-3 fix: previously this function was missing COGS entirely.
  // netIncome was revenue - expenses, treating COGS as zero. Fix:
  // delegate to getProfitLossReport so the two endpoints stay
  // consistent and the user gets a real income statement.
  const pl = getProfitLossReport(startDate, endDate, db);
  return {
    startDate,
    endDate,
    revenue: pl.totalRevenue,
    cogs: pl.totalCogs,
    expenses: pl.totalExpenses,
    netIncome: pl.netProfit,
    grossProfit: pl.grossProfit
  };
}

function getTrialBalance(asOfDate: string, db: Database.Database) {
  // MAJOR-1 fix (Phase 2 — GL refactor), TASK 34: backed by
  // AccountingService.getAllAccountBalances, i.e. journal_lines only
  // (account_id keyed). Legacy text_code-keyed journal_entries rows are
  // migrated into journal_lines at boot, so they are never summed here —
  // doing both would double-count.
  //
  // The output includes every account from chart_of_accounts, even
  // those with a zero balance, so the report shows the full account
  // list — not just the ones that happen to have movement. That is
  // the standard trial balance shape and is what auditors expect.

  const balances = AccountingService.getAllAccountBalances(db, asOfDate);

  // Materialize as a per-account row in the standard TB shape:
  //   account, total_debit, total_credit, balance (signed)
  const accounts = balances.map((b) => ({
    account_code: b.account_code,
    account_name: b.account_name,
    account_type: b.type,
    total_debit: b.total_debit,
    total_credit: b.total_credit,
    balance: b.balance,
    is_zero: b.total_debit === 0 && b.total_credit === 0
  }));

  const totalDebit = accounts.reduce((s, r) => s + r.total_debit, 0);
  const totalCredit = accounts.reduce((s, r) => s + r.total_credit, 0);
  const balanced = Math.abs(totalDebit - totalCredit) < 0.01;

  return {
    asOfDate,
    accounts,
    total_debit: totalDebit,
    total_credit: totalCredit,
    balanced,
    note: 'Built from chart_of_accounts joined to journal_lines, the ' +
          'authoritative double-entry record. Legacy text_code-keyed ' +
          'journal_entries rows are migrated into journal_lines at boot ' +
          'and are not summed separately. New postings go through ' +
          'AccountingService.postEntry.'
  };
}

function getGeneralLedger(startDate: string, endDate: string, db: Database.Database) {
  // report-query-integrity: the general ledger reports the GL itself —
  // journal_lines joined to chart_of_accounts, voided lines excluded —
  // with a per-account running balance. The previous implementation
  // returned the customer subledger and survives renamed below.
  return db.prepare(`
    SELECT jl.id,
      jl.line_date as transaction_date,
      coa.code as account_code,
      coa.name as account_name,
      COALESCE(jl.reference_type, '') as transaction_type,
      -- Reference No is the source-document pointer (#id), not the
      -- description — aliasing description here made it duplicate the
      -- remarks column.
      COALESCE('#' || jl.reference_id, '') as reference_no,
      jl.reference_id,
      jl.debit,
      jl.credit,
      SUM(jl.debit - jl.credit) OVER (
        PARTITION BY coa.id ORDER BY jl.line_date, jl.id
        ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
      ) as balance,
      jl.description as remarks
    FROM journal_lines jl
    JOIN chart_of_accounts coa ON coa.id = jl.account_id
    WHERE jl.voided = 0 AND jl.line_date BETWEEN ? AND ?
    ORDER BY jl.line_date, jl.id
  `).all(startDate, endDate);
}

/** Former body of getGeneralLedger — kept under its true name. */
function getCustomerLedgerReport(startDate: string, endDate: string, db: Database.Database) {
  return db.prepare(`
    SELECT * FROM customer_ledger WHERE transaction_date BETWEEN ? AND ? ORDER BY transaction_date, id
  `).all(startDate, endDate);
}

// ═══════════════════════════════════════════════════════════════
//  BATCH EXPIRY (report-query-integrity: declared client endpoints resolve)
// ═══════════════════════════════════════════════════════════════

interface ExpiryReportRow {
  id: number;
  item_id: number;
  item_code: string;
  item_name: string;
  batch_no: string;
  warehouse_id: number;
  warehouse_name: string;
  quantity_remaining: number;
  unit_cost: number;
  received_date: string;
  expiry_date: string | null;
  days_remaining: number;
  status: 'expired' | 'expiring' | 'normal';
  halted: boolean;
  gl_account?: string | null;
}

/** Batches carrying an expiry_date with stock remaining, classified as
 * expired / expiring (within `thresholdDays`) / normal. Backs
 * GET /reports/expiry. */
function getExpiryReport(
  db: Database.Database,
  opts: { warehouseId?: number; thresholdDays?: number; status?: string } = {}
): ExpiryReportRow[] {
  const threshold = opts.thresholdDays ?? 30;
  const rows = db.prepare(`
    SELECT sb.id, i.id as item_id, i.item_code, i.item_name, sb.batch_no,
      w.id as warehouse_id, w.warehouse_name,
      sb.quantity_remaining, sb.unit_cost, sb.received_date,
      date(sb.expiry_date) as expiry_date,
      CAST(julianday(sb.expiry_date) - julianday(date('now', 'localtime')) AS INTEGER) as days_remaining,
      ${columnExistsSafe(db, 'stock_batches', 'halted') ? 'sb.halted' : '0'} as halted,
      (SELECT je.debit_account
       FROM stock_movements sm
       LEFT JOIN journal_entries je ON je.reference_id = sm.id AND je.reference_type = 'WRITE_OFF'
       WHERE sm.batch_id = sb.id AND sm.movement_type = 'WRITE_OFF'
       ORDER BY sm.movement_date DESC LIMIT 1
      ) as gl_account
    FROM stock_batches sb
    JOIN items i ON sb.item_id = i.id
    LEFT JOIN batch_stock_by_location bsl ON bsl.id = (
      SELECT id FROM batch_stock_by_location WHERE batch_id = sb.id AND quantity_physical > 0
      ORDER BY quantity_physical DESC, id ASC LIMIT 1)
    LEFT JOIN locations l ON l.id = bsl.location_id
    JOIN warehouses w ON w.id = l.warehouse_id
    WHERE sb.quantity_remaining > 0 AND sb.expiry_date IS NOT NULL
      ${opts.warehouseId ? 'AND l.warehouse_id = @warehouseId' : ''}
    ORDER BY sb.expiry_date ASC
  `).all(opts.warehouseId ? { warehouseId: opts.warehouseId } : {}) as Array<Omit<ExpiryReportRow, 'status'>>;

  const classified = rows.map((r) => ({
    ...r,
    status: (r.days_remaining < 0 ? 'expired' : r.days_remaining <= threshold ? 'expiring' : 'normal') as ExpiryReportRow['status'],
  }));

  if (opts.status && ['expired', 'expiring', 'normal'].includes(opts.status)) {
    return classified.filter((r) => r.status === opts.status);
  }
  return classified;
}

/** Batches expiring within `days` (expired ones first), for the dashboard
 * alert feed. Backs GET /dashboard/expiry-alerts. */
function getExpiryAlerts(db: Database.Database, days: number): Array<{
  item_id: number; item_name: string; batch_no: string;
  warehouse_name: string; expiry_date: string; days_remaining: number;
}> {
  return db.prepare(`
    SELECT i.id as item_id, i.item_name, sb.batch_no,
      w.warehouse_name,
      date(sb.expiry_date) as expiry_date,
      CAST(julianday(sb.expiry_date) - julianday(date('now', 'localtime')) AS INTEGER) as days_remaining
    FROM stock_batches sb
    JOIN items i ON sb.item_id = i.id
    LEFT JOIN batch_stock_by_location bsl ON bsl.id = (
      SELECT id FROM batch_stock_by_location WHERE batch_id = sb.id AND quantity_physical > 0
      ORDER BY quantity_physical DESC, id ASC LIMIT 1)
    LEFT JOIN locations l ON l.id = bsl.location_id
    JOIN warehouses w ON w.id = l.warehouse_id
    WHERE sb.quantity_remaining > 0 AND sb.expiry_date IS NOT NULL
      AND sb.expiry_date <= date('now', 'localtime', '+' || @days || ' days')
    ORDER BY sb.expiry_date ASC
    LIMIT 10
  `).all({ days }) as Array<{
    item_id: number; item_name: string; batch_no: string;
    warehouse_name: string; expiry_date: string; days_remaining: number;
  }>;
}

/** Guarded column probe for optional schema additions (halted). */
export function columnExistsSafe(db: Database.Database, table: string, column: string): boolean {
  return (db.pragma(`table_info('${table}')`) as Array<{ name: string }>).some(c => c.name === column);
}

// ═══════════════════════════════════════════════════════════════
//  INVENTORY VALUATION (expired-stock plan Phase 4.2)
// ═══════════════════════════════════════════════════════════════

export interface ValuationBucket { qty: number; value: number }

export interface InventoryValuationReport {
  as_of_date: string;
  sellable: ValuationBucket;
  reserved: ValuationBucket;   // subset of sellable — reported separately, NOT additive
  expired: ValuationBucket;    // stock at the EXPIRED system warehouse
  damaged: ValuationBucket;    // batches with status_override = 'DAMAGED'
  writtenOff: { count: number; qty: number; totalValue: number };
  totalPhysical: ValuationBucket; // (sellable − reserved) + expired + damaged
  invariant: string;
}

/**
 * Inventory valuation at cost with the plan's fixed bucket semantics:
 *  - sellable: non-expired, non-halted batches at non-system warehouses
 *    (everything that could still be sold — EXPIRED/DAMAGED warehouses are
 *    excluded by construction, and expired batches there can't resurface).
 *  - reserved: subset of sellable currently held by ACTIVE reservations
 *    (reported for visibility; not additive with sellable).
 *  - expired: batches at the EXPIRED warehouse (cost-basis value).
 *  - damaged: batches whose batch_stock_by_location.status_override is
 *    'DAMAGED' (cost-basis value; empty when the batch-locations feature
 *    flag is off).
 *  - writtenOff: count/qty/value of WRITE_OFF movements (qty is 0 on the
 *    shelf — this bucket is historical).
 *  - totalPhysical = (sellable − reserved) + expired + damaged.
 *
 * Invariant: accurate as of the last boot sweep — a batch that expired but
 * hasn't been swept yet still shows under sellable (the boot task runs
 * before listen, so the window is one server lifetime at most).
 *
 * All values are at the batch's unit_cost (cost basis), never selling price.
 */
function getInventoryValuation(db: Database.Database): InventoryValuationReport {
  const asOfDate = new Date().toISOString().split('T')[0];
  const expiredWh = db.prepare(
    `SELECT id FROM warehouses WHERE warehouse_code = 'EXPIRED' AND is_active = 1`
  ).get() as { id: number } | undefined;
  const expiredWhId = expiredWh?.id ?? -1; // -1 matches nothing when missing
  const featureOn = columnExistsSafe(db, 'settings', 'key') &&
    !!(db.prepare(`SELECT 1 FROM settings WHERE key = 'feature_batch_locations' AND value = '1'`).get());

  const round2 = (n: number) => Math.round(n * 100) / 100;
  const sum = (rows: Array<{ q: number; v: number }>): ValuationBucket => ({
    qty: round2(rows.reduce((s, r) => s + r.q, 0)),
    value: round2(rows.reduce((s, r) => s + r.v, 0)),
  });

  // sellable = batches NOT at the EXPIRED warehouse, not expired by date,
  // not halted. Per-batch rows so cost basis stays exact.
  // D31: attribute each batch to the warehouse of its largest bin, once.
  // EXISTS in both buckets would count a multi-warehouse batch twice.
  const sellableRows = db.prepare(`
    SELECT sb.quantity_remaining as q, sb.quantity_remaining * sb.unit_cost as v
    FROM stock_batches sb
    LEFT JOIN batch_stock_by_location bsl ON bsl.id = (
      SELECT id FROM batch_stock_by_location WHERE batch_id = sb.id AND quantity_physical > 0
      ORDER BY quantity_physical DESC, id ASC LIMIT 1)
    LEFT JOIN locations l ON l.id = bsl.location_id
    WHERE sb.quantity_remaining > 0
      AND (l.warehouse_id IS NULL OR l.warehouse_id <> @expiredWh)
      AND (sb.expiry_date IS NULL OR date(sb.expiry_date) >= date('now', 'localtime'))
      ${columnExistsSafe(db, 'stock_batches', 'halted') ? 'AND COALESCE(sb.halted, 0) = 0' : ''}
  `).all({ expiredWh: expiredWhId }) as Array<{ q: number; v: number }>;
  const sellable = sum(sellableRows);

  // reserved = sellable quantity currently held by ACTIVE reservations
  // (legacy path: stock_reservations; subset of sellable by definition).
  const reservedRows = db.prepare(`
    SELECT sr.quantity_reserved as q,
           sr.quantity_reserved * COALESCE(sb.unit_cost, 0) as v
    FROM stock_reservations sr
    LEFT JOIN stock_batches sb ON sb.id = sr.batch_id
    WHERE sr.status = 'ACTIVE'
  `).all() as Array<{ q: number; v: number }>;
  const reserved = sum(reservedRows);

  // expired = everything sitting at the EXPIRED warehouse (cost basis).
  const expiredRows = db.prepare(`
    SELECT sb.quantity_remaining as q, sb.quantity_remaining * sb.unit_cost as v
    FROM stock_batches sb
    LEFT JOIN batch_stock_by_location bsl ON bsl.id = (
      SELECT id FROM batch_stock_by_location WHERE batch_id = sb.id AND quantity_physical > 0
      ORDER BY quantity_physical DESC, id ASC LIMIT 1)
    LEFT JOIN locations l ON l.id = bsl.location_id
    WHERE sb.quantity_remaining > 0
      AND l.warehouse_id = @expiredWh
  `).all({ expiredWh: expiredWhId }) as Array<{ q: number; v: number }>;
  const expired = sum(expiredRows);

  // damaged = batches flagged DAMAGED via location override (feature-flag
  // path only; joins back to stock_batches for cost basis).
  let damagedRows: Array<{ q: number; v: number }> = [];
  if (featureOn) {
    damagedRows = db.prepare(`
      SELECT SUM(bsl.quantity_physical) as q,
             SUM(bsl.quantity_physical) * sb.unit_cost as v
      FROM batch_stock_by_location bsl
      JOIN stock_batches sb ON sb.id = bsl.batch_id
      WHERE bsl.quantity_physical > 0 AND bsl.status_override = 'DAMAGED'
      GROUP BY sb.id
    `).all() as Array<{ q: number; v: number }>;
  }
  const damaged = sum(damagedRows);

  // writtenOff = historical roll-up of WRITE_OFF movements.
  const wo = db.prepare(`
    SELECT COUNT(*) as count,
           COALESCE(SUM(ABS(sm.quantity)), 0) as qty,
           COALESCE(SUM(sm.financial_value), 0) as totalValue
    FROM stock_movements sm
    WHERE sm.movement_type = 'WRITE_OFF'
  `).get() as { count: number; qty: number; totalValue: number };

  return {
    as_of_date: asOfDate,
    sellable,
    reserved,
    expired,
    damaged,
    writtenOff: {
      count: wo.count,
      qty: round2(wo.qty),
      totalValue: round2(wo.totalValue),
    },
    totalPhysical: {
      qty: round2(sellable.qty - reserved.qty + expired.qty + damaged.qty),
      value: round2(sellable.value - reserved.value + expired.value + damaged.value),
    },
    invariant: 'Accurate as of the last boot sweep — batches expired since the last server start still appear under sellable until the next startup sweep moves them.',
  };
}


function getCashFlow(startDate: string, endDate: string, db: Database.Database) {
  // Same money-movement tables as the dashboard cash position
  // (cashService.collectFlows — payments, expenses, salary_payments,
  // purchases) so the two reports agree by construction. The old
  // implementation only read customer_ledger PAYMENT credits and EXPENSE
  // debits, ignoring supplier payments, salaries, refunds and direct
  // purchases, so it systematically undercounted cash out.
  //
  // Period flow = cumulative flows at endDate minus cumulative flows at
  // the day before startDate. collectFlows seeds opening balances as
  // inflow on both sides, so they cancel out and only movements inside
  // the range remain. Summing across all accounts gives the company-wide
  // cash movement.
  const dayBeforeStart = db.prepare(
    `SELECT date(?, '-1 day') as d`
  ).get(startDate) as { d: string };
  const atEnd = collectFlows(db, endDate);
  const beforeStart = collectFlows(db, dayBeforeStart.d);

  let totalInflow = 0;
  let totalOutflow = 0;
  for (const a of CASH_ACCOUNTS) {
    const now = atEnd.get(a.key)!;
    const earlier = beforeStart.get(a.key)!;
    totalInflow += now.inflow - earlier.inflow;
    totalOutflow += now.outflow - earlier.outflow;
  }

  return {
    startDate, endDate, totalInflow, totalOutflow,
    netCashFlow: totalInflow - totalOutflow,
    // Additive: per-movement drill-down for the report's grid. Same
    // sources/filters as the totals above, so they always agree.
    movements: getCashMovements(startDate, endDate, db),
  };
}

export interface CashFlowMovement {
  date: string;
  /** 'payment_received' | 'refund' | 'supplier_payment' | 'expense' | 'salary' */
  type: string;
  reference: string;
  party: string;
  method: string;
  description: string;
  /** Signed: positive = money in, negative = money out. */
  amount: number;
}

/** The individual movements behind getCashFlow's inflow/outflow — same
 * source tables and date range, filtered to the same tracked accounts so
 * the movement grid sums to the summary cards by construction. Methods
 * that normalizeCashMethod maps outside CASH_ACCOUNTS are excluded for
 * exactly the reason the cards exclude them: 'credit' rows are AR
 * adjustments (no money moved) and 'unclassified' methods never reach
 * the card totals. Newest first. */
function getCashMovements(startDate: string, endDate: string, db: Database.Database): CashFlowMovement[] {
  const tracked = new Set(CASH_ACCOUNTS.map((a) => a.key));
  const out: CashFlowMovement[] = [];

  const push = (row: {
    date: string; type: string; reference: string | null;
    party: string | null; method: string | null; description: string | null; amount: number;
  }): void => {
    const key = normalizeCashMethod(row.method);
    if (!key || !tracked.has(key)) return;
    out.push({
      date: row.date,
      type: row.type,
      reference: row.reference || '',
      party: row.party || '',
      method: row.method || '',
      description: row.description || '',
      amount: Math.round(row.amount * 100) / 100,
    });
  };

  // Customer payments: positive = money in, negative = refund paid out.
  const customerRows = db.prepare(`
    SELECT p.payment_date as date, p.payment_no as reference,
           c.customer_name as party, p.payment_method as method, p.notes as description, p.amount
    FROM payments p LEFT JOIN customers c ON c.id = p.customer_id
    WHERE p.customer_id IS NOT NULL AND p.voided_at IS NULL AND p.payment_date BETWEEN ? AND ?
    ORDER BY p.payment_date DESC
  `).all(startDate, endDate) as Array<{ date: string; reference: string; party: string | null; method: string | null; description: string | null; amount: number }>;
  for (const r of customerRows) {
    if (r.amount > 0) push({ ...r, type: 'payment_received', amount: r.amount });
    else if (r.amount < 0) push({ ...r, type: 'refund', amount: r.amount });
  }

  // Supplier payments: money out.
  const supplierRows = db.prepare(`
    SELECT p.payment_date as date, p.payment_no as reference,
           s.supplier_name as party, p.payment_method as method, p.notes as description, p.amount
    FROM payments p LEFT JOIN suppliers s ON s.id = p.supplier_id
    WHERE p.supplier_id IS NOT NULL AND p.voided_at IS NULL AND p.amount > 0 AND p.payment_date BETWEEN ? AND ?
    ORDER BY p.payment_date DESC
  `).all(startDate, endDate) as Array<{ date: string; reference: string; party: string | null; method: string | null; description: string | null; amount: number }>;
  for (const r of supplierRows) {
    push({ ...r, type: 'supplier_payment', amount: -r.amount });
  }

  // Expenses: money out once approved/submitted (draft/cancelled are not).
  const expenseRows = db.prepare(`
    SELECT e.expense_date as date, e.expense_no as reference,
           COALESCE(NULLIF(e.vendor_name, ''), e.expense_category) as party,
           e.payment_method as method, e.description as description, e.amount
    FROM expenses e
    WHERE ${ACTIVE_EXPENSE_STATUS('e')} AND COALESCE(e.payment_method, '') <> 'Credit' AND e.expense_date BETWEEN ? AND ?
    ORDER BY e.expense_date DESC
  `).all(startDate, endDate) as Array<{ date: string; reference: string; party: string | null; method: string | null; description: string | null; amount: number }>;
  for (const r of expenseRows) {
    push({ ...r, type: 'expense', amount: -r.amount });
  }

  // Salary payments: money out.
  const supplierAdvances = db.prepare(`
    SELECT a.prepay_date AS date, 'ADV-' || a.id AS reference,
      s.supplier_name AS party, a.payment_method AS method, a.notes AS description, a.amount
    FROM supplier_prepayments a JOIN suppliers s ON s.id = a.supplier_id
    WHERE a.voided_at IS NULL AND a.prepay_date BETWEEN ? AND ?
  `).all(startDate, endDate) as Array<{ date: string; reference: string; party: string | null; method: string | null; description: string | null; amount: number }>;
  for (const source of supplierAdvances) push({ ...source, type: 'supplier_advance', amount: -source.amount });

  const expensePayments = db.prepare(`
    SELECT p.payment_date AS date, e.expense_no AS reference,
           COALESCE(NULLIF(e.vendor_name, ''), e.expense_category) AS party,
           p.payment_method AS method, e.description, p.amount
    FROM expense_payments p JOIN expenses e ON e.id = p.expense_id
    WHERE p.voided_at IS NULL AND p.payment_date BETWEEN ? AND ?
    ORDER BY p.payment_date DESC
  `).all(startDate, endDate) as Array<{ date: string; reference: string; party: string | null; method: string | null; description: string | null; amount: number }>;
  for (const payment of expensePayments) push({ ...payment, type: 'expense_payment', amount: -payment.amount });

  const salaryRows = db.prepare(`
    SELECT sp.payment_date as date, COALESCE(NULLIF(sp.reference_no, ''), sp.id) as reference,
           TRIM(COALESCE(e.first_name, '') || ' ' || COALESCE(e.last_name, '')) as party,
           sp.payment_method as method, sp.notes as description, sp.amount
    FROM salary_payments sp LEFT JOIN employees e ON e.id = sp.employee_id
    WHERE sp.status != 'cancelled' AND sp.voided_at IS NULL AND sp.payment_date BETWEEN ? AND ?
    ORDER BY sp.payment_date DESC
  `).all(startDate, endDate) as Array<{ date: string; reference: string; party: string | null; method: string | null; description: string | null; amount: number }>;
  for (const r of salaryRows) {
    push({ ...r, type: 'salary', amount: -r.amount });
  }

  // Owner equity: capital contributions are money in.
  const capitalRows = db.prepare(`
    SELECT capital_date as date, capital_no as reference, 'Owner' as party,
           payment_method as method, note as description, amount
    FROM owner_capital
    WHERE status = 'posted' AND capital_date BETWEEN ? AND ?
    ORDER BY capital_date DESC
  `).all(startDate, endDate) as Array<{ date: string; reference: string; party: string | null; method: string | null; description: string | null; amount: number }>;
  for (const r of capitalRows) {
    push({ ...r, type: 'owner_capital', amount: r.amount });
  }

  // Cash-kind owner withdrawals are money out (goods move no cash).
  const withdrawalRows = db.prepare(`
    SELECT withdrawal_date as date, withdrawal_no as reference, 'Owner' as party,
           payment_method as method, note as description, amount
    FROM owner_withdrawals
    WHERE status = 'posted' AND kind = 'cash' AND withdrawal_date BETWEEN ? AND ?
    ORDER BY withdrawal_date DESC
  `).all(startDate, endDate) as Array<{ date: string; reference: string; party: string | null; method: string | null; description: string | null; amount: number }>;
  for (const r of withdrawalRows) {
    push({ ...r, type: 'owner_withdrawal', amount: -r.amount });
  }

  const loanRows = db.prepare(`
    SELECT l.disbursement_date as date, l.id as reference,
           TRIM(COALESCE(e.first_name, '') || ' ' || COALESCE(e.last_name, '')) as party,
           l.payment_method as method, l.purpose as description, l.amount
    FROM employee_loans l LEFT JOIN employees e ON e.id = l.employee_id
    WHERE l.disbursement_date BETWEEN ? AND ? AND l.voided_at IS NULL
    ORDER BY l.disbursement_date DESC
  `).all(startDate, endDate) as Array<{ date: string; reference: number; party: string | null; method: string | null; description: string | null; amount: number }>;
  for (const r of loanRows) {
    push({ ...r, reference: `#${r.reference}`, type: 'loan_disbursement', amount: -r.amount });
  }

  const loanRepayRows = db.prepare(`
    SELECT lr.payment_date as date, COALESCE(NULLIF(lr.reference_no, ''), lr.id) as reference,
           TRIM(COALESCE(e.first_name, '') || ' ' || COALESCE(e.last_name, '')) as party,
           lr.payment_method as method, lr.notes as description, lr.amount
    FROM employee_loan_repayments lr
    LEFT JOIN employees e ON e.id = lr.employee_id
    WHERE (lr.repayment_type = 'direct' OR lr.journal_entry_id IS NOT NULL) AND lr.payment_date BETWEEN ? AND ? AND lr.voided_at IS NULL
    ORDER BY lr.payment_date DESC
  `).all(startDate, endDate) as Array<{ date: string; reference: string | number; party: string | null; method: string | null; description: string | null; amount: number }>;
  for (const r of loanRepayRows) {
    push({ ...r, reference: String(r.reference), type: 'loan_repayment', amount: r.amount });
  }

  // Supplier refunds (money in once POSTED).
  const refundRows = db.prepare(`
    SELECT sr.refund_date as date, sr.refund_no as reference,
           s.supplier_name as party, sr.payment_method as method,
           sr.reference_no as description, sr.amount
    FROM supplier_refunds sr
    LEFT JOIN suppliers s ON s.id = sr.supplier_id
    WHERE sr.status = 'POSTED' AND sr.refund_date BETWEEN ? AND ?
    ORDER BY sr.refund_date DESC
  `).all(startDate, endDate) as Array<{ date: string; reference: string; party: string | null; method: string | null; description: string | null; amount: number }>;
  for (const r of refundRows) {
    push({ ...r, type: 'supplier_refund', amount: r.amount });
  }

  out.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  return out;
}

function getTaxSummary(startDate: string, endDate: string, db: Database.Database) {
  const output = AccountingService.getPeriodMovement(db, { accountCodes: ['2100'], startDate, endDate });
  const input = AccountingService.getPeriodMovement(db, { accountCodes: ['1320'], startDate, endDate });
  const totalTax = roundCurrency(output.total_credit - output.total_debit);
  const inputTax = roundCurrency(input.total_debit - input.total_credit);
  return { total_tax: totalTax, input_tax: inputTax, net_tax: roundCurrency(totalTax - inputTax) };
}

function getDailySales(startDate: string, endDate: string, db: Database.Database) {
  return db.prepare(`
    SELECT invoice_date, COUNT(*) as count, ${netRevenueSum()} as total
    FROM invoices WHERE invoice_date BETWEEN ? AND ? AND ${NET_REVENUE_STATUS()}
    GROUP BY invoice_date ORDER BY invoice_date
  `).all(startDate, endDate);
}

function getMonthlySales(year: string, db: Database.Database) {
  return db.prepare(`
    SELECT strftime('%m', invoice_date) as month, COUNT(*) as count, ${netRevenueSum()} as total
    FROM invoices WHERE strftime('%Y', invoice_date) = ? AND ${NET_REVENUE_STATUS()}
    GROUP BY month ORDER BY month
  `).all(year);
}

function getGrossProfit(startDate: string, endDate: string, db: Database.Database) {
  const revenue = db.prepare(`SELECT ${netRevenueSum()} as total FROM invoices WHERE invoice_date BETWEEN ? AND ? AND ${NET_REVENUE_STATUS()}`).get(startDate, endDate) as { total: number };
  const cogs = cogsForPeriod(db, startDate, endDate);
  return { startDate, endDate, revenue: revenue.total, cogs, grossProfit: revenue.total - cogs, margin: revenue.total > 0 ? ((revenue.total - cogs) / revenue.total * 100) : 0 };
}

// ═══════════════════════════════════════════════════════════════
//  CASH / TILL RECONCILIATION
// ═══════════════════════════════════════════════════════════════

interface CashReconciliationRow {
  key: string;
  name: string;
  opening_balance: number;
  inflow: number;
  outflow: number;
  net: number;
  expected_balance: number;
  counted_balance: number | null;
  variance: number | null;
  notes: string | null;
  reconciled: boolean;
  reconciled_at: string | null;
}

/**
 * End-of-day cash reconciliation for `date`: for every tracked account
 * (Cash, Bank, Easypaisa, JazzCash, UPaisa) the opening balance, day
 * inflow/outflow/net and the expected (book) closing balance, merged
 * with any previously saved counted amounts and variance.
 */
function getCashReconciliation(db: Database.Database, date: string): {
  date: string;
  accounts: CashReconciliationRow[];
  totals: {
    total_opening: number;
    total_inflow: number;
    total_outflow: number;
    total_closing: number;
  };
} {
  const accounts = getCashAccountTotals(db, date);

  const savedRows = db.prepare(`
    SELECT account_key, counted_balance, notes, updated_at
    FROM cash_reconciliations
    WHERE reconciliation_date = ?
  `).all(date) as Array<{
    account_key: string;
    counted_balance: number | null;
    notes: string | null;
    updated_at: string | null;
  }>;
  const savedByKey = new Map(savedRows.map((r) => [r.account_key, r]));

  const rows: CashReconciliationRow[] = accounts.map((a) => {
    const saved = savedByKey.get(a.key);
    const counted = saved && saved.counted_balance !== null && saved.counted_balance !== undefined
      ? Math.round(Number(saved.counted_balance) * 100) / 100
      : null;
    return {
      key: a.key,
      name: a.name,
      opening_balance: a.opening,
      inflow: a.inflow,
      outflow: a.outflow,
      net: a.net,
      expected_balance: a.closing,
      counted_balance: counted,
      variance: counted === null ? null : Math.round((counted - a.closing) * 100) / 100,
      notes: saved?.notes ?? null,
      reconciled: counted !== null,
      reconciled_at: saved?.updated_at ?? null,
    };
  });

  return {
    date,
    accounts: rows,
    totals: {
      total_opening: rows.reduce((s, r) => s + r.opening_balance, 0),
      total_inflow: rows.reduce((s, r) => s + r.inflow, 0),
      total_outflow: rows.reduce((s, r) => s + r.outflow, 0),
      total_closing: rows.reduce((s, r) => s + r.expected_balance, 0),
    },
  };
}

type CashReconciliationEntry = {
  key: string;
  counted_balance: number | null;
  notes?: string | null;
};

function upsertCashReconciliationEntries(
  upsert: Database.Statement<unknown[]>,
  date: string,
  entries: CashReconciliationEntry[],
  expected: Map<string, number>,
  userId: number
): void {
  const validKeys = new Set(CASH_ACCOUNTS.map((a) => a.key));

  for (const entry of entries) {
    if (!validKeys.has(entry.key)) {
      throw new Error(`Unknown account key: ${entry.key}`);
    }
    const counted = entry.counted_balance === null || entry.counted_balance === undefined
      ? null
      : Math.round(Number(entry.counted_balance) * 100) / 100;
    const accountName = CASH_ACCOUNTS.find((a) => a.key === entry.key)!.name;
    const expectedBalance = expected.get(entry.key)!;
    const variance = counted === null ? null : Math.round((counted - expectedBalance) * 100) / 100;
    upsert.run(
      date, entry.key, accountName,
      expectedBalance, counted, variance,
      entry.notes?.trim() ? entry.notes.trim() : null,
      userId
    );
  }
}

/**
 * Save the counted end-of-day amounts for `date` (upsert per account).
 * Expected balances are snapshotted into the row so the audit trail
 * survives later transactions, and the variance is recomputed against
 * the snapshot. Returns the refreshed reconciliation for the date.
 */
function saveCashReconciliation(
  db: Database.Database,
  date: string,
  entries: Array<{ key: string; counted_balance: number | null; notes?: string | null }>,
  userId: number
): ReturnType<typeof getCashReconciliation> {
  const expected = new Map(getCashAccountTotals(db, date).map((a) => [a.key, a.closing]));

  const upsert = db.prepare(`
    INSERT INTO cash_reconciliations (
      reconciliation_date, account_key, account_name,
      expected_balance, counted_balance, variance, notes, reconciled_by
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(reconciliation_date, account_key) DO UPDATE SET
      expected_balance = excluded.expected_balance,
      counted_balance = excluded.counted_balance,
      variance = excluded.variance,
      notes = excluded.notes,
      reconciled_by = excluded.reconciled_by,
      updated_at = CURRENT_TIMESTAMP
  `);

  db.transaction(() => {
    upsertCashReconciliationEntries(upsert, date, entries, expected, userId);
  })();

  return getCashReconciliation(db, date);
}

/**
 * GL reconciliation report (ACC-10 short-term, design D8).
 * Per account pairing: the GL balance from journal_lines alongside its
 * operational derivation, plus the delta. Read-only; mutates nothing.
 *
 *   Inventory (1200)  ← stock_batches cost value (+ legacy item stock)
 *   AR (1100)         ← Σ open-invoice balance_amount
 *   AP (2000)         ← Σ latest supplier_ledger running balance
 *   Cash family       ← payment sums per method + opening balances
 */
function getGLReconciliation(asOfDate: string, db: Database.Database) {
  const acctId = (code: string): number | undefined =>
    (db.prepare('SELECT id FROM chart_of_accounts WHERE code = ?').get(code) as { id: number } | undefined)?.id;

  const glBalance = (code: string): number => {
    const id = acctId(code);
    return id ? AccountingService.getAccountBalance(db, id, asOfDate).balance : 0;
  };

  const round = (v: number): number => Number(Math.round(Number(v + 'e+2')) + 'e-2');

  const rows: Array<{ pairing: string; account_code: string; gl_balance: number; operational_balance: number; delta: number }> = [];

  // --- Inventory: GL 1200 vs stock_batches cost value ---------------------
  const batchValue = db.prepare(`
    SELECT COALESCE(SUM(quantity_remaining * unit_cost), 0) as v
    FROM stock_batches WHERE quantity_remaining > 0
  `).get() as { v: number };
  const legacyValue = db.prepare(`
    SELECT COALESCE(SUM(i.current_stock * i.standard_cost), 0) as v
    FROM items i
    WHERE i.is_active = 1 AND i.current_stock > 0
      AND NOT EXISTS (SELECT 1 FROM stock_batches sb WHERE sb.item_id = i.id AND sb.quantity_remaining > 0)
  `).get() as { v: number };
  const inventoryOp = round(batchValue.v + legacyValue.v);
  rows.push({
    pairing: 'Inventory',
    account_code: '1200',
    gl_balance: round(glBalance('1200')),
    operational_balance: inventoryOp,
    delta: round(glBalance('1200') - inventoryOp),
  });

  // --- AR: GL 1100 vs open invoice balances --------------------------------
  // H4: same outstanding predicate as every AR surface — GL 1100 moves on
  // returns/refunds exactly as the invoice balance does, so the control
  // totals must be computed the same way to reconcile.
  const arOpRow = db.prepare(`
    SELECT COALESCE(SUM(balance_amount), 0) as total FROM invoices
    WHERE ${AR_OUTSTANDING()}
      AND invoice_date <= ?
  `).get(asOfDate) as { total: number };
  const arOp = round(arOpRow.total);
  rows.push({
    pairing: 'Accounts Receivable',
    account_code: '1100',
    gl_balance: round(glBalance('1100')),
    operational_balance: arOp,
    delta: round(glBalance('1100') - arOp),
  });

  // --- AP: GL 2000 vs the supplier ledger ------------------------------------
  // Summed over the filtered set rather than read from the highest-id row.
  // A reversal row carries the highest id but its stored `balance` was computed
  // against a pre-void read and `rebuildBalances` never refreshes it (that
  // rebuild excludes `reversed_by`), so the row is stale — and the column was
  // undefined after any void (audit PUR-004).
  const apOpRow = db.prepare(`
    SELECT COALESCE(SUM(debit) - SUM(credit), 0) AS total
    FROM supplier_ledger
    WHERE voided = 0 AND reversed_by IS NULL
  `).get() as { total: number };
  const apOp = round(apOpRow.total);
  rows.push({
    pairing: 'Accounts Payable',
    account_code: '2000',
    gl_balance: round(glBalance('2000')),
    operational_balance: apOp,
    delta: round(glBalance('2000') - apOp),
  });

  // --- Cash family: GL cash accounts vs opening balances + payment flows ---
  for (const account of CASH_ACCOUNTS) {
    // Operational derivation mirrors getCashAccountTotals:
    // opening seed + cumulative inflows − cumulative outflows.
    const totals = getCashAccountTotals(db, asOfDate).find(t => t.key === account.key);
    const opBalance = totals ? round(totals.closing) : 0;
    const glCode = ({ cash: '1000', bank: '1010', easypaisa: '1020', jazzcash: '1030', upaisa: '1040' } as Record<string, string>)[account.key] ?? null;
    const gl = glCode ? round(glBalance(glCode)) : 0;
    if (!glCode) continue;
    rows.push({
      pairing: `Cash (${account.name})`,
      account_code: glCode,
      gl_balance: gl,
      operational_balance: opBalance,
      delta: round(gl - opBalance),
    });
  }

  return { as_of_date: asOfDate, pairings: rows };
}

export default {
  getARAgingReport, getAPAgingReport, getCustomerStatements, getTopDebtors, getDSOMetric,
  getReceivablesSummary, getProfitLossReport, getBalanceSheet, getIncomeStatement,
  getTrialBalance, getGeneralLedger, getCustomerLedgerReport, getCashFlow, getTaxSummary, getDailySales, getMonthlySales,
  getGrossProfit, getBatchTraceability,
  getCashReconciliation, saveCashReconciliation,
  getGLReconciliation,
  getExpiryReport, getExpiryAlerts,
  getInventoryValuation,
};
