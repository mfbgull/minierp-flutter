import Database from 'better-sqlite3';
import { generateDocNo, generateReceiptBatchNo } from '../utils/sequence';
import { sanitizeSortParams, PURCHASE_SORT_COLUMNS } from '../utils/sqlSanitizer';
import StockMovementModel from './StockMovement';
import ItemModel from './Item';
import SupplierLedgerModel from './SupplierLedger';
import AccountingService from '../services/accountingService';
import ledgerUtils from '../utils/ledgerUtils';
import { requireSupplierForPurchase } from '../utils/purchaseValidation';
import { roundQty } from '../utils/quantity';
import { roundCurrency } from '../utils/currency';
import { BusinessRuleError } from '../utils/businessRuleError';
import { SqlParam } from '../utils/sqlTypes';
import { assertInboundDateNotRetroactive } from '../services/inventoryEffectiveDate';
import { assertNoPartyAdjustment } from '../utils/partyAdjustmentBalances';
import { appendAdjustmentSettlements } from '../utils/partyAdjustmentDetails';

interface Purchase {
  id: number;
  purchase_no: string;
  item_id: number;
  warehouse_id: number;
  quantity: number;
  unit_cost: number;
  total_cost: number;
  input_tax_amount: number;
  supplier_id?: number;
  supplier_name?: string;
  purchase_date: string;
  invoice_no?: string;
  remarks?: string;
  batch_no?: string;
  batch_id?: number;
  returned_quantity?: number;
  voided_at?: string;
  voided_by?: number;
  void_reason?: string;
  paid_amount?: number;
  adjusted_amount?: number;
  settled_amount?: number;
  balance_amount?: number;
  created_by: number;
  created_at?: string;
  item_code?: string;
  item_name?: string;
  unit_of_measure?: string;
  warehouse_code?: string;
  warehouse_name?: string;
  created_by_username?: string;
}

interface PurchaseFilters {
  start_date?: string;
  end_date?: string;
  item_id?: number;
  warehouse_id?: number;
  supplier_id?: number;
  supplier_name?: string;
  search?: string;
  /** Opt-in for the grid's "Show Voided" toggle — default excludes voided. */
  include_voided?: boolean;
  limit?: number;
  sortBy?: string;
  sortOrder?: string;
  page?: number;
}

interface PaginatedPurchases {
  rows: Purchase[];
  total: number;
  pageNum: number;
  limitNum: number;
}

// Whitelisted sort columns → qualified SQL column for the list query (the
// item/warehouse/user joins make bare names ambiguous).
const PURCHASE_SORT_COLUMN_MAP: Record<string, string> = {
  purchase_no: 'p.purchase_no',
  purchase_date: 'p.purchase_date',
  item_name: 'i.item_name',
  supplier_name: 'p.supplier_name',
  quantity: 'p.quantity',
  unit_cost: 'p.unit_cost',
  total_cost: 'p.total_cost',
  // ORDER BY can reference the SELECT aliases.
  paid_amount: 'paid_amount',
  balance_amount: 'balance_amount',
  warehouse_name: 'w.warehouse_name',
  created_at: 'p.created_at',
};

interface CreatePurchaseDTO {
  item_id: number;
  warehouse_id: number;
  quantity: number;
  unit_cost: number;
  input_tax_amount?: number;
  supplier_id?: number;
  supplier_name?: string;
  purchase_date: string;
  invoice_no?: string;
  remarks?: string;
  expiry_date?: string;
}

// One line of a multi-item direct purchase — the header-level fields
// (warehouse/date/supplier/invoice/remarks) are shared by all lines.
interface CreatePurchaseLineDTO {
  item_id: number;
  quantity: number;
  unit_cost: number;
  input_tax_amount?: number;
  expiry_date?: string;
}

interface CreatePurchaseBatchDTO {
  warehouse_id: number;
  purchase_date: string;
  supplier_id?: number;
  invoice_no?: string;
  remarks?: string;
  items: CreatePurchaseLineDTO[];
}

class PurchaseModel {
  static generatePurchaseNo(db: Database.Database): string {
    return generateDocNo(db, 'PURCH');
  }

  static generateBatchNo(db: Database.Database): string {
    return generateReceiptBatchNo(db, 'PUR');
  }

  static generateMovementNo(db: Database.Database): string {
    return generateDocNo(db, 'STK');
  }

  private static validateCreateDTO(data: CreatePurchaseDTO, db: Database.Database): void {
    if (data.input_tax_amount !== undefined && (typeof data.input_tax_amount !== 'number' || !Number.isFinite(data.input_tax_amount) || data.input_tax_amount < 0 || data.input_tax_amount > 1e9)) {
      throw new BusinessRuleError(400, 'Recoverable input tax must be a non-negative finite amount');
    }
    if (!data.item_id || data.item_id <= 0) throw new Error('Invalid item_id');
    if (!data.warehouse_id || data.warehouse_id <= 0) throw new Error('Invalid warehouse_id');
    if (!data.quantity || data.quantity <= 0) throw new Error('Quantity must be positive');
    if (data.unit_cost === undefined || data.unit_cost < 0) throw new Error('unit_cost must be non-negative');
    if (!data.purchase_date) throw new Error('purchase_date is required');
    // ACCT-005: no purchase may exist without an identified,
    // active supplier — regardless of amount, payment method or
    // user role. Checked before any row is written so a rejected
    // purchase creates no record, line, journal entry or side effect.
    requireSupplierForPurchase(data.supplier_id, db);
  }

  /**
   * A linked supplier wins over any free-text name: resolve the display
   * name from the suppliers table so purchases always show the
   * supplier's current name.
   */
  private static resolveSupplier(
    supplierId: number | undefined,
    fallbackName: string | undefined,
    db: Database.Database
  ): { id?: number; name?: string } {
    if (!supplierId) return { name: fallbackName };
    const supplier = db.prepare(
      'SELECT id, supplier_name FROM suppliers WHERE id = ?'
    ).get(supplierId) as { id: number; supplier_name: string } | undefined;
    if (!supplier) throw new Error(`Supplier ${supplierId} not found`);
    return { id: supplier.id, name: supplier.supplier_name };
  }

  /**
   * Insert ONE purchase row plus its full side-effect chain — stock
   * batch, stock movement, stock balances/current_stock refresh,
   * supplier AP entry, GL posting (ACC-02), activity log. A purchase with
   * a linked supplier posts on credit (Cr 2000 AP + supplier ledger); one
   * without is an immediate purchase (Cr 1000 Cash, no AP). Runs inside
   * the caller's transaction; both [recordPurchase] and
   * [recordPurchaseMulti] funnel through here.
   */
  private static writePurchaseRow(
    data: CreatePurchaseDTO,
    resolvedSupplierId: number | undefined,
    resolvedSupplierName: string | undefined,
    userId: number,
    db: Database.Database
  ): Purchase {
    const { item_id, warehouse_id, quantity, unit_cost, purchase_date, invoice_no, remarks, expiry_date } = data;

    // ACCT-006 D4: a receipt dated before an existing movement would insert a
    // batch that becomes FIFO-oldest beneath sales already costed and posted,
    // silently restating history the system cannot re-derive.
    assertInboundDateNotRetroactive(db, {
      itemId: item_id,
      warehouseId: warehouse_id,
      effectiveDate: purchase_date,
      documentLabel: `Purchase dated ${purchase_date}`,
    });

    const purchaseNo = this.generatePurchaseNo(db);
    const batchNo = this.generateBatchNo(db);

    const purchaseStmt = db.prepare(`
      INSERT INTO purchases (
        purchase_no, item_id, warehouse_id, quantity, unit_cost, total_cost,
        supplier_id, supplier_name, purchase_date, invoice_no, remarks, created_by, input_tax_amount
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const totalCost = roundQty(quantity * unit_cost);
    const inputTax = roundCurrency(data.input_tax_amount ?? 0);
    const totalPayable = roundCurrency(totalCost + inputTax);

    const result = purchaseStmt.run(
      purchaseNo,
      item_id,
      warehouse_id,
      quantity,
      unit_cost,
      totalCost,
      resolvedSupplierId || null,
      resolvedSupplierName || null,
      purchase_date,
      invoice_no || null,
      remarks || null,
      userId,
      inputTax
    );

    const purchaseId = result.lastInsertRowid as number;

    // Create a stock_batch record for the purchased item. Identity comes
    // from the INSERT result (task 3.4 / PUR-02 residue) — re-querying
    // (source_type, source_id) could return another writer's batch when
    // id spaces ever collide.
    const batchResult = db.prepare(`
      INSERT INTO stock_batches (
        batch_no, item_id, warehouse_id, source_type,
        source_id, quantity_original, quantity_remaining,
        unit_cost, received_date, expiry_date
      ) VALUES (?, ?, ?, 'PURCHASE', ?, ?, ?, ?, ?, ?)
    `).run(
      batchNo,
      item_id,
      warehouse_id,
      purchaseId,
      quantity,
      quantity,
      unit_cost,
      purchase_date,
      ItemModel.batchExpiryDate(db, item_id, expiry_date)
    );
    const outputBatchId = Number(batchResult.lastInsertRowid);

    // BUG-013: keep batch_stock_by_location in step from the moment the batch
    // exists. Not gated on feature_batch_locations — the flag chooses which
    // source is READ, never whether the second source is maintained. Without
    // this, a batch bought while the flag was off has no location row, and a
    // later flag flip makes the sellable query report 0 for it.
    StockMovementModel.syncBatchStockByLocationForNewBatch(outputBatchId, warehouse_id, quantity, db);

    // Record stock movement linked to the new batch
    const movementNo = this.generateMovementNo(db);
    db.prepare(`
      INSERT INTO stock_movements (
        movement_no, item_id, warehouse_id, movement_type,
        quantity, unit_cost, reference_doctype, reference_docno,
        remarks, movement_date, created_by, batch_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      movementNo,
      item_id,
      warehouse_id,
      'PURCHASE',
      quantity,
      unit_cost,
      'Purchase',
      purchaseNo,
      `Purchase: ${purchaseNo}${resolvedSupplierName ? ' from ' + resolvedSupplierName : ''} (batch ${outputBatchId})`,
      purchase_date,
      userId,
      outputBatchId
    );

    // Update purchase record with batch info
    db.prepare(`
      UPDATE purchases SET batch_no = ?, batch_id = ? WHERE id = ?
    `).run(batchNo, outputBatchId, purchaseId);

    // Update stock_balances
    const existingBalance = db.prepare(`
      SELECT * FROM stock_balances
      WHERE item_id = ? AND warehouse_id = ?
    `).get(item_id, warehouse_id) as Record<string, unknown> | undefined;

    if (existingBalance) {
      db.prepare(`
        UPDATE stock_balances
        SET quantity_physical = quantity_physical + ?,
            last_updated = CURRENT_TIMESTAMP
        WHERE item_id = ? AND warehouse_id = ?
      `).run(quantity, item_id, warehouse_id);
    } else {
      db.prepare(`
        INSERT INTO stock_balances (item_id, warehouse_id, quantity_physical)
        VALUES (?, ?, ?)
      `).run(item_id, warehouse_id, quantity);
    }

    // S-3: refresh the extension mirror now that both the stock_balances row
    // and the bin row (seeded above) exist. Ungated — see syncStockBalancesExtension.
    StockMovementModel.syncStockBalancesExtension(item_id, warehouse_id, db);

    StockMovementModel.refreshItemStockMirror(item_id, db);

    // Supplier AP entry: a linked purchase increases the supplier's
    // payable balance (mirrors the PO submit flow's PURCHASE_ORDER
    // entry; the payment flow then credits it down).
    if (resolvedSupplierId) {
      SupplierLedgerModel.createEntry({
        supplier_id: resolvedSupplierId,
        transaction_date: purchase_date,
        transaction_type: 'PURCHASE',
        reference_no: purchaseNo,
        debit: totalPayable,
        credit: 0,
        description: `Purchase ${purchaseNo}`,
      }, db);
      SupplierLedgerModel.rebuildBalances(resolvedSupplierId, db);
    }

    // GL posting (ACC-02): Dr 1200 Inventory Asset / Cr 2000 AP for a
    // supplier-linked purchase (settled later through the supplier-payment
    // path, which posts its own cash-side entry). A purchase with no
    // supplier is an immediate (counter / walk-in) purchase — there is no
    // ledger to owe, so it must not create an AP liability. It credits the
    // cash account instead (ACC-02 / H12: no supplier-less credit posting).
    AccountingService.postPurchaseEntry(db, {
      purchaseId,
      purchaseNo,
      totalCost,
      inputTaxAmount: inputTax,
      purchaseDate: purchase_date,
      paymentMethod: resolvedSupplierId ? 'credit' : 'cash',
      userId,
    });

    // Mark the movement financially posted so no backfill treats it
    // as unposted (audit ACC-02 note).
    db.prepare(`
      UPDATE stock_movements SET financial_posted = 1
      WHERE reference_docno = ? AND movement_type = 'PURCHASE'
    `).run(purchaseNo);

    db.prepare(`
      INSERT INTO activity_log (user_id, action, entity_type, entity_id, description)
      VALUES (?, ?, ?, ?, ?)
    `).run(
      userId,
      'CREATE',
      'Purchase',
      purchaseId,
      `Recorded purchase ${purchaseNo}: ${quantity} units (Batch: ${batchNo}, Cost: ${unit_cost}/unit)`
    );

    return this.getById(purchaseId, db) as Purchase;
  }

  static recordPurchase(data: CreatePurchaseDTO, userId: number, db: Database.Database): Purchase {
    this.validateCreateDTO(data, db);
    const { id, name } = this.resolveSupplier(data.supplier_id, data.supplier_name, db);
    const transaction = db.transaction(() => this.writePurchaseRow(data, id, name, userId, db));
    return transaction();
  }

  /**
   * Record one direct purchase containing MULTIPLE items: every line
   * becomes its own `purchases` row (own doc no, batch, movement, ledger
   * and GL entries) but ALL lines commit or roll back together in a
   * single better-sqlite3 transaction.
   */
  static recordPurchaseMulti(data: CreatePurchaseBatchDTO, userId: number, db: Database.Database): Purchase[] {
    if (Object.prototype.hasOwnProperty.call(data, 'input_tax_amount')) throw new BusinessRuleError(400, 'Provide recoverable input tax on each purchase item');
    if (!data.warehouse_id || data.warehouse_id <= 0) throw new Error('Invalid warehouse_id');
    if (!data.purchase_date) throw new Error('purchase_date is required');
    if (!Array.isArray(data.items) || data.items.length === 0) throw new Error('At least one purchase item is required');
    for (const line of data.items) {
      this.validateCreateDTO({
        ...line,
        warehouse_id: data.warehouse_id,
        purchase_date: data.purchase_date,
        supplier_id: data.supplier_id,
      }, db);
    }

    const { id, name } = this.resolveSupplier(data.supplier_id, undefined, db);

    const transaction = db.transaction(() => {
      const rows = data.items.map((line) => this.writePurchaseRow(
        {
          item_id: line.item_id,
          warehouse_id: data.warehouse_id,
          quantity: line.quantity,
          unit_cost: line.unit_cost,
          input_tax_amount: line.input_tax_amount,
          purchase_date: data.purchase_date,
          expiry_date: line.expiry_date,
          supplier_id: data.supplier_id,
          invoice_no: data.invoice_no,
          remarks: data.remarks,
        },
        id,
        name,
        userId,
        db
      ));
      const insert = db.prepare('INSERT INTO purchase_submission_items (root_purchase_id, purchase_id, line_index) VALUES (?, ?, ?)');
      rows.forEach((row, index) => insert.run(rows[0].id, row.id, index));
      return rows;
    });

    return transaction();
  }

  /**
   * ACCT-005 — an update may not strip the supplier off a
   * purchase: a purchase row must always name an identified,
   * active supplier. `supplier_id` null/undefined in the patch
   * means "leave unchanged" (the header keeps its supplier);
   * an explicit null/0/non-numeric or an unknown/inactive
   * supplier is rejected before anything is written.
   */
  static assertSupplierSurvivesUpdate(
    patch: { supplier_id?: number | null },
    currentSupplierId: number | null,
    db: Database.Database
  ): number {
    const next = patch.supplier_id === undefined
      ? currentSupplierId
      : patch.supplier_id;
    // next === null here means the caller explicitly tried to
    // null the supplier — reject via the same rule.
    return requireSupplierForPurchase(next ?? null, db);
  }

  static getAll(filters: PurchaseFilters = {}, db: Database.Database): PaginatedPurchases {
    const pageNum = filters.page || 1;
    const limitNum = filters.limit || 10;

    const select = `
      SELECT
        p.*,
        i.item_code,
        i.item_name,
        i.unit_of_measure,
        w.warehouse_code,
        w.warehouse_name,
        u.username as created_by_username,
        COALESCE(pa.paid_amount, 0) as paid_amount,
        ROUND(p.total_cost + p.input_tax_amount, 2) AS total_payable,
        v.adjusted_amount, v.settled_amount,
        CASE WHEN v.adjusted_amount > 0 AND v.total_payable - v.returned_amount - v.settled_amount <= 0.005 THEN 'Settled'
          WHEN v.paid_amount > 0 AND v.total_payable - v.returned_amount - v.settled_amount <= 0.005 THEN 'Paid'
          ELSE NULL END as settlement_status,
        MAX(0, ROUND(v.total_payable - v.returned_amount - v.settled_amount, 2)) as balance_amount
      FROM purchases p
      JOIN direct_purchase_payables v ON v.id = p.id
      JOIN items i ON p.item_id = i.id
      JOIN warehouses w ON p.warehouse_id = w.id
      JOIN users u ON p.created_by = u.id
      LEFT JOIN (
        SELECT purchase_id, SUM(amount) as paid_amount
        FROM purchase_allocations WHERE voided_at IS NULL GROUP BY purchase_id
      ) pa ON pa.purchase_id = p.id
      WHERE 1=1
    `;
    const conditions: string[] = [];
    const params: SqlParam[] = [];

    // Voided purchases stay off the grid unless explicitly requested
    // (the client's "Show Voided" toggle sends include_voided=1). The
    // shared where-clause keeps the COUNT query consistent with the
    // page rows.
    if (!filters.include_voided) {
      conditions.push('p.voided_at IS NULL');
    }

    if (filters.start_date) {
      conditions.push('p.purchase_date >= ?');
      params.push(filters.start_date);
    }

    if (filters.end_date) {
      conditions.push('p.purchase_date <= ?');
      params.push(filters.end_date);
    }

    if (filters.item_id) {
      conditions.push('p.item_id = ?');
      params.push(filters.item_id);
    }

    if (filters.warehouse_id) {
      conditions.push('p.warehouse_id = ?');
      params.push(filters.warehouse_id);
    }

    if (filters.supplier_id) {
      conditions.push('p.supplier_id = ?');
      params.push(filters.supplier_id);
    }

    if (filters.supplier_name) {
      conditions.push('p.supplier_name LIKE ?');
      params.push(`%${filters.supplier_name}%`);
    }

    if (filters.search) {
      conditions.push('(p.purchase_no LIKE ? OR i.item_name LIKE ? OR p.supplier_name LIKE ?)');
      const term = `%${filters.search}%`;
      params.push(term, term, term);
    }

    const where = conditions.length ? ` AND ${conditions.join(' AND ')}` : '';

    // Sort — whitelisted via sqlSanitizer, mapped to qualified columns
    // (default matches the pre-paging behavior: newest purchase first).
    const { column, order } = sanitizeSortParams(
      filters.sortBy || 'purchase_date',
      filters.sortOrder || 'DESC',
      PURCHASE_SORT_COLUMNS,
      'purchase_date',
      'DESC'
    );
    const sortColumn = PURCHASE_SORT_COLUMN_MAP[column] || 'p.purchase_date';

    const offset = (pageNum - 1) * limitNum;
    const purchases = db
      .prepare(`${select}${where} ORDER BY ${sortColumn} ${order}, p.id DESC LIMIT ? OFFSET ?`)
      .all(...params, limitNum, offset) as Purchase[];

    const countRow = db
      .prepare(`SELECT COUNT(*) as total FROM purchases p
        JOIN items i ON p.item_id = i.id
        JOIN warehouses w ON p.warehouse_id = w.id
        JOIN users u ON p.created_by = u.id
        WHERE 1=1${where}`)
      .get(...params) as { total: number };

    return { rows: purchases, total: countRow.total, pageNum, limitNum };
  }

  static getById(id: number, db: Database.Database): Purchase | undefined {
    return db.prepare(`
      SELECT
        p.*,
        i.item_code,
        i.item_name,
        i.unit_of_measure,
        w.warehouse_code,
        w.warehouse_name,
        u.username as created_by_username,
        COALESCE(pa.paid_amount, 0) as paid_amount,
        ROUND(p.total_cost + p.input_tax_amount, 2) AS total_payable,
        v.adjusted_amount, v.settled_amount,
        CASE WHEN v.adjusted_amount > 0 AND v.total_payable - v.returned_amount - v.settled_amount <= 0.005 THEN 'Settled'
          WHEN v.paid_amount > 0 AND v.total_payable - v.returned_amount - v.settled_amount <= 0.005 THEN 'Paid'
          ELSE NULL END as settlement_status,
        MAX(0, ROUND(v.total_payable - v.returned_amount - v.settled_amount, 2)) as balance_amount
      FROM purchases p
      JOIN direct_purchase_payables v ON v.id = p.id
      JOIN items i ON p.item_id = i.id
      JOIN warehouses w ON p.warehouse_id = w.id
      JOIN users u ON p.created_by = u.id
      LEFT JOIN (
        SELECT purchase_id, SUM(amount) as paid_amount
        FROM purchase_allocations WHERE voided_at IS NULL GROUP BY purchase_id
      ) pa ON pa.purchase_id = p.id
      WHERE p.id = ?
    `).get(id) as Purchase | undefined;
  }

  /**
   * Payments allocated to this direct purchase (`purchase_allocations`)
   * — the payment header joined with the per-purchase allocation amount,
   * newest first. Mirrors `PurchaseOrderModel.getPayments`; the client
   * renders these as the purchase's payment history.
   */
  static getPayments(purchaseId: number, db: Database.Database): Array<{
    id: number; payment_no: string; payment_date: string;
    payment_method: string; reference_no: string; notes: string; amount: number;
  }> {
    const rows = db.prepare(`
      SELECT p.id, p.payment_no, p.payment_date, p.payment_method,
             p.reference_no, p.notes, pa.amount
      FROM purchase_allocations pa JOIN payments p ON pa.payment_id = p.id
      WHERE pa.purchase_id = ? AND pa.voided_at IS NULL ORDER BY p.payment_date DESC, p.id DESC
    `).all(purchaseId) as Array<{
      id: number; payment_no: string; payment_date: string;
      payment_method: string; reference_no: string; notes: string; amount: number;
    }>;
    appendAdjustmentSettlements(db, rows, { kind: 'purchase', id: purchaseId });
    return rows;
  }

  static getSummaryByItem(item_id: number, db: Database.Database) {
    return db.prepare(`
      SELECT
        COUNT(*) as purchase_count,
        SUM(quantity) as total_quantity,
        SUM(total_cost) as total_cost,
        AVG(unit_cost) as avg_unit_cost,
        MIN(purchase_date) as first_purchase_date,
        MAX(purchase_date) as last_purchase_date
      FROM purchases
      WHERE item_id = ? AND voided_at IS NULL
    `).get(item_id);
  }

  static getSummaryByDateRange(start_date: string, end_date: string, db: Database.Database) {
    return db.prepare(`
      SELECT
        COUNT(*) as purchase_count,
        SUM(quantity) as total_quantity,
        SUM(total_cost) as total_cost,
        COUNT(DISTINCT item_id) as unique_items,
        COUNT(DISTINCT supplier_name) as unique_suppliers
      FROM purchases
      WHERE purchase_date BETWEEN ? AND ? AND voided_at IS NULL
    `).get(start_date, end_date);
  }

  static getTopSuppliers(limit: number = 10, db: Database.Database) {
    return db.prepare(`
      SELECT
        supplier_name,
        COUNT(*) as purchase_count,
        SUM(quantity) as total_quantity,
        SUM(total_cost) as total_cost
      FROM purchases
      WHERE supplier_name IS NOT NULL AND voided_at IS NULL
      GROUP BY supplier_name
      ORDER BY total_cost DESC
      LIMIT ?
    `).all(limit);
  }

  /**
   * Void a purchase (PUR-03, task 3.2) — replaces hard delete.
   * Guards: open purchase returns, returned stock, sold stock, allocations.
   * Reverses subledger (append-only), voids the GL entry, removes only the
   * genuinely remaining stock, stamps void attribution.
   */
  static void(id: number, userId: number, reason: string, db: Database.Database): boolean {
    if (!reason || !reason.trim()) {
      throw new Error('A void reason is required');
    }

    const purchase = this.getById(id, db);
    if (!purchase) {
      throw new Error('Purchase not found');
    }

    const existing = db.prepare(
      'SELECT voided_at FROM purchases WHERE id = ?'
    ).get(id) as { voided_at: string | null } | undefined;
    if (existing?.voided_at) {
      throw new Error(`Purchase ${purchase.purchase_no} is already voided`);
    }

    // Model-layer period guard (CODE-001): the controller check is not a
    // guard — any internal caller reaches this path. Assert on the document
    // date before the write transaction opens.
    AccountingService.assertPeriodNotClosed(
      db,
      purchase.purchase_date,
      `Purchase ${purchase.purchase_no} void`
    );

    const transaction = db.transaction(() => {
      // Guard: a purchase with recorded payments cannot be voided —
      assertNoPartyAdjustment(db, 'purchase', id);
      // the allocations/ledger would be orphaned. Reverse payments first.
      const paymentAlloc = db.prepare(
        'SELECT id FROM purchase_allocations WHERE purchase_id = ? AND voided_at IS NULL LIMIT 1'
      ).get(id) as { id: number } | undefined;
      if (paymentAlloc) {
        throw new Error(
          'Cannot void purchase with recorded payments — delete the payments first'
        );
      }

      // Guard: open (non-voided) purchase returns against this purchase.
      const openReturn = db.prepare(`
        SELECT id FROM purchase_returns
        WHERE source_type = 'PURCHASE' AND source_id = ? AND status != 'VOIDED'
        LIMIT 1
      `).get(id) as { id: number } | undefined;
      if (openReturn) {
        throw new Error(
          `Cannot void purchase ${purchase.purchase_no} — void its purchase returns first`
        );
      }

      // Guard: any returned quantity makes the return history unreversable.
      const returned = roundQty(Number((purchase as { returned_quantity?: number }).returned_quantity) || 0);
      if (returned > 0.001) {
        throw new Error(
          `Cannot void purchase ${purchase.purchase_no} — ${returned} unit(s) already returned`
        );
      }

      // Find the stock_batch created by this purchase
      const batch = db.prepare(`
        SELECT id, batch_no, quantity_original, quantity_remaining, unit_cost
        FROM stock_batches
        WHERE source_type = 'PURCHASE' AND source_id = ?
      `).get(id) as { id: number; batch_no: string; quantity_original: number; quantity_remaining: number; unit_cost: number } | undefined;

      // Guard: stock already sold — remaining < original means consumption
      // happened that cannot be attributed back once the purchase is voided.
      if (batch) {
        const original = roundQty(Number(batch.quantity_original));
        const remaining = roundQty(Number(batch.quantity_remaining));
        if (remaining < original - 0.01) {
          throw new Error(
            `Cannot void purchase ${purchase.purchase_no} — ${(original - remaining).toFixed(3)} unit(s) of its stock already sold/consumed`
          );
        }
      }

      // Reverse the supplier AP entry posted at record time (keeps the
      // running balance chain consistent).
      if (purchase.supplier_id) {
        const rows = db.prepare(
          `SELECT id FROM supplier_ledger
           WHERE supplier_id = ? AND reference_no = ? AND transaction_type = 'PURCHASE' AND voided = 0`
        ).all(purchase.supplier_id, purchase.purchase_no) as Array<{ id: number }>;
        for (const row of rows) {
          ledgerUtils.reverseLedgerEntry('supplier_ledger', row.id, `purchase ${purchase.purchase_no} voided`);
        }
      }

      // Void the GL journal entry posted at record time (Dr Inventory / Cr AP).
      AccountingService.voidJournalLinesByReference(db, 'PURCHASE', id, {
        voidedBy: userId,
        voidReason: reason.trim(),
      });
      const ownedHeaders = db.prepare<[number, number], { readonly id: number }>(`
        SELECT je.id FROM journal_entries je
        WHERE je.voided = 0
          AND ((je.reference_type = 'PURCHASE' AND je.reference_id = ?)
            OR EXISTS (
              SELECT 1 FROM journal_lines owned
              WHERE owned.journal_entry_id = je.id
                AND owned.reference_type = 'PURCHASE' AND owned.reference_id = ?
            ))
          AND NOT EXISTS (
            SELECT 1 FROM journal_lines active
            WHERE active.journal_entry_id = je.id AND active.voided = 0
          )
      `).all(id, id);
      for (const header of ownedHeaders) {
        StockMovementModel.voidJournalEntry(header.id, db);
      }

      if (batch && batch.quantity_remaining > 0) {
        // D31: empty the batch's bins in the same step. recordMovement refreshes
        // the balance mirror FROM the bins, so a bin left holding the units
        // would restore the exact stock this void just removed.
        db.prepare(`
          UPDATE batch_stock_by_location
          SET quantity_physical = 0, quantity_reserved = 0, quantity_available = 0
          WHERE batch_id = ?
        `).run(batch.id);

        // ADJUSTMENT movement to remove only the genuinely remaining stock.
        // No financial leg: the Dr 1200 / Cr 2000 group above is already
        // voided, and a second posting here credits inventory twice and books
        // a shrinkage expense for goods that were returned, not lost. Same
        // contract as the create-side twins in Invoice.ts and PurchaseReturn.ts.
        StockMovementModel.recordMovement(
          {
            item_id: purchase.item_id,
            warehouse_id: purchase.warehouse_id,
            movement_type: 'ADJUSTMENT',
            quantity: -batch.quantity_remaining,
            unit_cost: batch.unit_cost,
            skipAdjustmentFinancialPosting: true,
            reference_doctype: 'PURCHASE_VOID',
            reference_docno: purchase.purchase_no,
            remarks: `Stock reversed - Purchase ${purchase.purchase_no} voided (batch ${batch.batch_no}): ${reason.trim()}`,
            movement_date: purchase.purchase_date,
          },
          userId,
          db
        );

        // Zero out the batch record (keep for FK integrity with stock_movements)
        db.prepare('UPDATE stock_batches SET quantity_remaining = 0 WHERE id = ?').run(batch.id);
      }

      // Stamp void attribution instead of deleting
      db.prepare(`
        UPDATE purchases
        SET voided_at = datetime('now'), voided_by = ?, void_reason = ?
        WHERE id = ?
      `).run(userId, reason.trim(), id);

      db.prepare(`
        INSERT INTO activity_log (user_id, action, entity_type, entity_id, description)
        VALUES (?, ?, ?, ?, ?)
      `).run(
        userId,
        'VOID',
        'Purchase',
        id,
        `Voided purchase ${purchase.purchase_no}: ${reason.trim()}`
      );
    });

    transaction();

    return true;
  }
}

export default PurchaseModel;
