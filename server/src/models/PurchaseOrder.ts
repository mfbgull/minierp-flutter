import Database from 'better-sqlite3';
import StockMovementModel from './StockMovement';
import ItemModel from './Item';
import AccountingService from '../services/accountingService';
import { generateDocNo, generateReceiptBatchNo } from '../utils/sequence';
import { sanitizeSortParams, PURCHASE_ORDER_SORT_COLUMNS } from '../utils/sqlSanitizer';
import { StockBalance } from '../types';
import logger from '../utils/logger';
import { addCurrency, multiplyCurrency, roundCurrency } from '../utils/currency';
import { requireSupplierForPurchase } from '../utils/purchaseValidation';
import { assertInboundDateNotRetroactive } from '../services/inventoryEffectiveDate';
import { roundQty, qtyEpsilon } from '../utils/quantity';
import { BusinessRuleError } from '../utils/businessRuleError';
import { assertNoPartyAdjustment } from '../utils/partyAdjustmentBalances';
import { appendAdjustmentSettlements } from '../utils/partyAdjustmentDetails';

interface PurchaseOrder {
  id: number;
  po_no: string;
  supplier_id: number;
  po_date: string;
  expected_delivery_date?: string;
  status: string;
  total_amount: number;
  notes?: string;
  warehouse_id?: number;
  created_by: number;
  created_at?: string;
  updated_at?: string;
  supplier_name?: string;
  supplier_code?: string;
  warehouse_name?: string;
  warehouse_code?: string;
  created_by_username?: string;
  paid_amount?: number;
  adjusted_amount?: number;
  settled_amount?: number;
  balance_amount?: number;
}

interface PurchaseOrderItem {
  id: number;
  po_id: number;
  item_id: number;
  quantity: number;
  received_quantity: number;
  unit_price: number;
  amount: number;
  input_tax_amount: number;
  expiry_date?: string | null;
  item_code?: string;
  item_name?: string;
  unit_of_measure?: string;
  pending_quantity?: number;
}

interface GoodsReceipt {
  id: number;
  receipt_no: string;
  po_id: number;
  receipt_date: string;
  warehouse_id: number;
  remarks?: string;
  created_by: number;
  created_at?: string;
  warehouse_name?: string;
  created_by_username?: string;
  total_quantity?: number;
  total_amount?: number;
  voided_at?: string | null;
  void_reason?: string | null;
}

interface CreatePurchaseOrderDTO {
  supplier_id: number;
  po_date: string;
  expected_delivery_date?: string;
  status?: string;
  notes?: string;
  warehouse_id?: number;
  items: Array<{
    item_id: number;
    quantity: number;
    unit_price: number;
    input_tax_amount?: number;
  }>;
}

interface CreateGoodsReceiptDTO {
  po_id: number;
  receipt_date: string;
  warehouse_id: number;
  remarks?: string;
  items: Array<{
    po_item_id: number;
    received_quantity: number;
  }>;
}

interface PurchaseOrderFilters {
  supplier_id?: number;
  status?: string;
  search?: string;
  start_date?: string;
  end_date?: string;
  limit?: number;
  sortBy?: string;
  sortOrder?: string;
  page?: number;
}

interface PaginatedPurchaseOrders {
  rows: PurchaseOrder[];
  total: number;
  pageNum: number;
  limitNum: number;
}

// Whitelisted sort columns → qualified SQL column for the list query (the
// supplier/warehouse/user/allocations joins make bare names ambiguous).
const PURCHASE_ORDER_SORT_COLUMN_MAP: Record<string, string> = {
  po_no: 'po.po_no',
  po_date: 'po.po_date',
  supplier_name: 's.supplier_name',
  status: 'po.status',
  total_amount: 'po.total_amount',
  // Computed in the SELECT (total − paid allocations); SQLite resolves
  // the alias in ORDER BY.
  balance_amount: 'balance_amount',
  expected_delivery_date: 'po.expected_delivery_date',
  created_at: 'po.created_at',
};

class PurchaseOrderModel {
  private static inputTax(value: number | undefined): number {
    if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1e9)) {
      throw new BusinessRuleError(400, 'Recoverable input tax must be a nonnegative amount');
    }
    return roundCurrency(value ?? 0);
  }

  static create(data: CreatePurchaseOrderDTO, userId: number, db: Database.Database): PurchaseOrder {
    const { supplier_id, po_date, expected_delivery_date, status = 'Draft', notes, warehouse_id, items } = data;

    if (!items || items.length === 0) {
      throw new Error('At least one item is required');
    }

    // ACCT-005: a purchase order is a purchase document —
    // it may not exist without an identified, active supplier.
    requireSupplierForPurchase(supplier_id, db);

    const transaction = db.transaction(() => {
      // Generate PO number
      const poNo = this.generatePONo(db);

      // ACC-18 interim: rounded money — each line is round(qty × price),
      // the header total is the sum of rounded lines.
      const totalAmount = items.reduce(
        (sum, item) => addCurrency(sum, addCurrency(multiplyCurrency(item.quantity, item.unit_price), this.inputTax(item.input_tax_amount))),
        0
      );

      // Insert PO header
      const poStmt = db.prepare(`
        INSERT INTO purchase_orders (
          po_no, supplier_id, po_date, expected_delivery_date,
          status, total_amount, notes, warehouse_id, created_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const poResult = poStmt.run(
        poNo,
        supplier_id,
        po_date,
        expected_delivery_date || null,
        status,
        totalAmount,
        notes || null,
        warehouse_id || null,
        userId
      );

      const poId = poResult.lastInsertRowid as number;

      // Insert PO items
      const itemStmt = db.prepare(`
        INSERT INTO purchase_order_items (
          po_id, item_id, quantity, unit_price, amount, expiry_date, input_tax_amount
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `);

      for (const item of items) {
        const amount = multiplyCurrency(item.quantity, item.unit_price);
        itemStmt.run(poId, item.item_id, item.quantity, item.unit_price, amount, (item as { expiry_date?: string | null }).expiry_date || null, this.inputTax(item.input_tax_amount));
      }

      // ACC-16: a PO is a commitment, not a liability. Posting Dr Inventory /
      // Cr AP at submission overstated both accounts and double-counted
      // against the PURCHASE posting at goods receipt. The sole inventory/AP
      // entry now happens in Purchase.recordPurchase.

      // Log activity
      db.prepare(`
        INSERT INTO activity_log (user_id, action, entity_type, entity_id, description)
        VALUES (?, ?, ?, ?, ?)
      `).run(
        userId,
        'CREATE',
        'PurchaseOrder',
        poId,
        `Created PO ${poNo} with ${items.length} items`
      );

      return this.getById(poId, db) as PurchaseOrder;
    });

    return transaction();
  }

  static generatePONo(db: Database.Database): string {
    return generateDocNo(db, 'PO');
  }

  /**
   * Atomic batch number for goods-receipt cost layers, same sequence as
   * the direct-purchase flow (BATCH-last_no) so numbers stay unique across
   * both purchase paths.
   */
  static generateBatchNo(db: Database.Database): string {
    return generateReceiptBatchNo(db, 'PUR');
  }

  static getAll(filters: PurchaseOrderFilters = {}, db: Database.Database): PaginatedPurchaseOrders {
    const pageNum = filters.page || 1;
    const limitNum = filters.limit || 10;

    const select = `
      SELECT
        po.*,
        s.supplier_name,
        s.supplier_code,
        w.warehouse_name,
        w.warehouse_code,
        u.username as created_by_username,
        COALESCE(pa.total_paid, 0) as paid_amount,
        v.adjusted_amount, v.settled_amount,
        CASE WHEN v.adjusted_amount > 0 AND v.total_payable - v.returned_amount - v.settled_amount <= 0.005 THEN 'Settled'
          WHEN v.paid_amount > 0 AND v.total_payable - v.returned_amount - v.settled_amount <= 0.005 THEN 'Paid'
          ELSE NULL END as settlement_status,
        MAX(0, ROUND(v.total_payable - v.returned_amount - v.settled_amount, 2)) as balance_amount
      FROM purchase_orders po
      JOIN purchase_order_payables v ON v.id = po.id
      JOIN suppliers s ON po.supplier_id = s.id
      LEFT JOIN warehouses w ON po.warehouse_id = w.id
      JOIN users u ON po.created_by = u.id
      LEFT JOIN (
        SELECT po_id, SUM(amount) as total_paid
        FROM po_allocations WHERE voided_at IS NULL
        GROUP BY po_id
      ) pa ON po.id = pa.po_id
      WHERE 1=1
    `;
    const conditions: string[] = [];
    const params: SqlParam[] = [];

    if (filters.supplier_id) {
      conditions.push('po.supplier_id = ?');
      params.push(filters.supplier_id);
    }

    if (filters.status) {
      conditions.push('po.status = ?');
      params.push(filters.status);
    }

    if (filters.search) {
      conditions.push('(po.po_no LIKE ? OR s.supplier_name LIKE ?)');
      const term = `%${filters.search}%`;
      params.push(term, term);
    }

    if (filters.start_date) {
      conditions.push('po.po_date >= ?');
      params.push(filters.start_date);
    }

    if (filters.end_date) {
      conditions.push('po.po_date <= ?');
      params.push(filters.end_date);
    }

    const where = conditions.length ? ` AND ${conditions.join(' AND ')}` : '';

    // Sort — whitelisted via sqlSanitizer, mapped to qualified columns
    // (default matches the pre-paging behavior: newest PO first).
    const { column, order } = sanitizeSortParams(
      filters.sortBy || 'po_date',
      filters.sortOrder || 'DESC',
      PURCHASE_ORDER_SORT_COLUMNS,
      'po_date',
      'DESC'
    );
    const sortColumn = PURCHASE_ORDER_SORT_COLUMN_MAP[column] || 'po.po_date';

    const offset = (pageNum - 1) * limitNum;
    const pos = db
      .prepare(`${select}${where} ORDER BY ${sortColumn} ${order}, po.id DESC LIMIT ? OFFSET ?`)
      .all(...params, limitNum, offset) as PurchaseOrder[];

    const countRow = db
      .prepare(`SELECT COUNT(*) as total FROM purchase_orders po
        JOIN suppliers s ON po.supplier_id = s.id
        WHERE 1=1${where}`)
      .get(...params) as { total: number };

    return { rows: pos, total: countRow.total, pageNum, limitNum };
  }

  static getById(id: number, db: Database.Database): PurchaseOrder | undefined {
    try {
      return db.prepare(`
        SELECT
          po.*,
          s.supplier_name,
          s.supplier_code,
          w.warehouse_name,
          w.warehouse_code,
          u.username as created_by_username,
          COALESCE(pa.total_paid, 0) as paid_amount,
          v.adjusted_amount, v.settled_amount,
          MAX(0, ROUND(v.total_payable - v.returned_amount - v.settled_amount, 2)) as balance_amount
        FROM purchase_orders po
        JOIN purchase_order_payables v ON v.id = po.id
        JOIN suppliers s ON po.supplier_id = s.id
        LEFT JOIN warehouses w ON po.warehouse_id = w.id
        JOIN users u ON po.created_by = u.id
        LEFT JOIN (
          SELECT po_id, SUM(amount) as total_paid
          FROM po_allocations WHERE voided_at IS NULL
          GROUP BY po_id
        ) pa ON po.id = pa.po_id
        WHERE po.id = ?
        GROUP BY po.id
      `).get(id) as PurchaseOrder | undefined;
    } catch (error) {
      logger.warn('PO balance query failed, falling back to base query:', error);
      return db.prepare(`
        SELECT
          po.*,
          s.supplier_name,
          s.supplier_code,
          w.warehouse_name,
          w.warehouse_code,
          u.username as created_by_username
        FROM purchase_orders po
        JOIN suppliers s ON po.supplier_id = s.id
        LEFT JOIN warehouses w ON po.warehouse_id = w.id
        JOIN users u ON po.created_by = u.id
        WHERE po.id = ?
      `).get(id) as PurchaseOrder | undefined;
    }
  }

  static getItems(poId: number, db: Database.Database): PurchaseOrderItem[] {
    return db.prepare(`
      SELECT
        poi.*,
        i.item_code,
        i.item_name,
        i.unit_of_measure,
        (poi.quantity - poi.received_quantity) as pending_quantity
      FROM purchase_order_items poi
      JOIN items i ON poi.item_id = i.id
      WHERE poi.po_id = ?
      ORDER BY poi.id
    `).all(poId) as PurchaseOrderItem[];
  }

  static update(id: number, data: Partial<CreatePurchaseOrderDTO>, userId: number, db: Database.Database): PurchaseOrder {
    const po = this.getById(id, db);

    if (!po) {
      throw new Error('Purchase Order not found');
    }

    if (po.status !== 'Draft') {
      throw new Error('Only Draft Purchase Orders can be edited');
    }

    const { supplier_id, po_date, expected_delivery_date, notes, warehouse_id } = data;

    // ACCT-005 — an update may not remove the supplier from a
    // purchase order. COALESCE keeps an omitted supplier_id, so
    // only an explicit null/invalid value is a rejection.
    if (supplier_id !== undefined) {
      requireSupplierForPurchase(supplier_id, db);
    }

    const transaction = db.transaction(() => {
      // Recalculate total from existing items (rounded once at the boundary)
      const totalRow = db.prepare(`
        SELECT COALESCE(SUM(amount + input_tax_amount), 0) as total
        FROM purchase_order_items
        WHERE po_id = ?
      `).get(id) as { total: number };
      const totalAmount = roundCurrency(totalRow.total);

      const stmt = db.prepare(`
        UPDATE purchase_orders
        SET supplier_id = COALESCE(?, supplier_id),
            po_date = COALESCE(?, po_date),
            expected_delivery_date = COALESCE(?, expected_delivery_date),
            total_amount = ?,
            notes = COALESCE(?, notes),
            warehouse_id = COALESCE(?, warehouse_id),
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `);

      stmt.run(
        supplier_id || null,
        po_date || null,
        expected_delivery_date || null,
        totalAmount,
        notes || null,
        warehouse_id || null,
        id
      );

      db.prepare(`
        INSERT INTO activity_log (user_id, action, entity_type, entity_id, description)
        VALUES (?, ?, ?, ?, ?)
      `).run(
        userId,
        'UPDATE',
        'PurchaseOrder',
        id,
        `Updated PO ${po.po_no}`
      );

      return this.getById(id, db) as PurchaseOrder;
    });

    return transaction();
  }

  static addItem(poId: number, itemData: { item_id: number; quantity: number; unit_price: number; input_tax_amount?: number }, db: Database.Database): PurchaseOrderItem {
    const po = this.getById(poId, db);

    if (!po) {
      throw new Error('Purchase Order not found');
    }

    if (po.status !== 'Draft') {
      throw new Error('Cannot add items to non-Draft Purchase Orders');
    }

    const transaction = db.transaction(() => {
      const amount = multiplyCurrency(itemData.quantity, itemData.unit_price);

      const stmt = db.prepare(`
        INSERT INTO purchase_order_items (po_id, item_id, quantity, unit_price, amount, input_tax_amount)
        VALUES (?, ?, ?, ?, ?, ?)
      `);

      const result = stmt.run(poId, itemData.item_id, itemData.quantity, itemData.unit_price, amount, this.inputTax(itemData.input_tax_amount));

      // Update total
      const totalAmount = db.prepare(`
        SELECT COALESCE(SUM(amount + input_tax_amount), 0) as total
        FROM purchase_order_items
        WHERE po_id = ?
      `).get(poId) as { total: number };

      db.prepare(`
        UPDATE purchase_orders
        SET total_amount = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(roundCurrency(totalAmount.total), poId);

      return db.prepare(`
        SELECT poi.*, i.item_code, i.item_name, i.unit_of_measure
        FROM purchase_order_items poi
        JOIN items i ON poi.item_id = i.id
        WHERE poi.id = ?
      `).get(result.lastInsertRowid) as PurchaseOrderItem;
    });

    return transaction();
  }

  static updateItem(itemId: number, itemData: { quantity: number; unit_price: number; input_tax_amount?: number }, db: Database.Database): PurchaseOrderItem {
    const item = db.prepare(`
      SELECT poi.*, po.status
      FROM purchase_order_items poi
      JOIN purchase_orders po ON poi.po_id = po.id
      WHERE poi.id = ?
    `).get(itemId) as { po_id: number; status: string } | undefined;

    if (!item) {
      throw new Error('Purchase Order Item not found');
    }

    if (item.status !== 'Draft') {
      throw new Error('Cannot edit items in non-Draft Purchase Orders');
    }

    const amount = multiplyCurrency(itemData.quantity, itemData.unit_price);

    const transaction = db.transaction(() => {
      db.prepare(`
        UPDATE purchase_order_items
        SET quantity = ?, unit_price = ?, amount = ?, input_tax_amount = COALESCE(?, input_tax_amount)
        WHERE id = ?
      `).run(itemData.quantity, itemData.unit_price, amount, itemData.input_tax_amount === undefined ? null : this.inputTax(itemData.input_tax_amount), itemId);

      // Update PO total
      const totalAmount = db.prepare(`
        SELECT COALESCE(SUM(amount + input_tax_amount), 0) as total
        FROM purchase_order_items
        WHERE po_id = ?
      `).get(item.po_id) as { total: number };

      db.prepare(`
        UPDATE purchase_orders
        SET total_amount = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(roundCurrency(totalAmount.total), item.po_id);

      return db.prepare(`
        SELECT poi.*, i.item_code, i.item_name, i.unit_of_measure
        FROM purchase_order_items poi
        JOIN items i ON poi.item_id = i.id
        WHERE poi.id = ?
      `).get(itemId) as PurchaseOrderItem;
    });

    return transaction();
  }

  static removeItem(itemId: number, db: Database.Database): boolean {
    const item = db.prepare(`
      SELECT poi.*, po.status
      FROM purchase_order_items poi
      JOIN purchase_orders po ON poi.po_id = po.id
      WHERE poi.id = ?
    `).get(itemId) as { po_id: number; status: string } | undefined;

    if (!item) {
      throw new Error('Purchase Order Item not found');
    }

    if (item.status !== 'Draft') {
      throw new Error('Cannot remove items from non-Draft Purchase Orders');
    }

    const transaction = db.transaction(() => {
      db.prepare('DELETE FROM purchase_order_items WHERE id = ?').run(itemId);

      // Update PO total
      const totalAmount = db.prepare(`
        SELECT COALESCE(SUM(amount + input_tax_amount), 0) as total
        FROM purchase_order_items
        WHERE po_id = ?
      `).get(item.po_id) as { total: number };

      db.prepare(`
        UPDATE purchase_orders
        SET total_amount = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(roundCurrency(totalAmount.total), item.po_id);

      return true;
    });

    return transaction();
  }

  static updateStatus(id: number, status: string, userId: number, db: Database.Database): PurchaseOrder {
    const po = this.getById(id, db);

    if (!po) {
      throw new Error('Purchase Order not found');
    }

    const validTransitions: Record<string, string[]> = {
      'Draft': ['Submitted', 'Cancelled'],
      'Submitted': ['Partially Received', 'Cancelled'],
      'Partially Received': ['Completed', 'Cancelled'],
      'Completed': [],
      'Cancelled': []
    };

    if (!validTransitions[po.status]?.includes(status)) {
      throw new Error(`Cannot transition from ${po.status} to ${status}`);
    }

    const transaction = db.transaction(() => {
      if (status === 'Cancelled') assertNoPartyAdjustment(db, 'purchase_order', id);
      db.prepare(`
        UPDATE purchase_orders
        SET status = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(status, id);

      // ACC-16: PO submission posts NOTHING — no GL entry, no supplier-
      // ledger debit. A submitted PO is a commitment, not a liability:
      // the payable comes into existence only when goods are received
      // (recordPurchase posts Dr inventory / Cr AP at receipt time).
      // Posting a debit here double-counted the commitment: a received-
      // and-paid PO left a spurious supplier credit and drove the GL AP
      // and supplier subledger permanently out of sync.
      void status;

      // ACC-16: no cancellation reversal is needed anymore — submission
      // never posted a commitment debit (see above), so there is nothing
      // to reverse. Received goods keep their real receipt-time AP; the
      // unreceived remainder was never a liability in the first place.

      db.prepare(`
        INSERT INTO activity_log (user_id, action, entity_type, entity_id, description)
        VALUES (?, ?, ?, ?, ?)
      `).run(
        userId,
        'UPDATE',
        'PurchaseOrder',
        id,
        `Changed PO ${po.po_no} status from ${po.status} to ${status}`
      );

      return this.getById(id, db) as PurchaseOrder;
    });

    return transaction();
  }

  static delete(id: number, userId: number, db: Database.Database): boolean {
    const po = this.getById(id, db);

    if (!po) {
      throw new Error('Purchase Order not found');
    }

    if (po.status !== 'Draft') {
      throw new Error('Only Draft Purchase Orders can be deleted');
    }

    db.transaction(() => {
      db.prepare('DELETE FROM purchase_order_items WHERE po_id = ?').run(id);
      db.prepare('DELETE FROM purchase_orders WHERE id = ?').run(id);

      db.prepare(`
        INSERT INTO activity_log (user_id, action, entity_type, entity_id, description)
        VALUES (?, ?, ?, ?, ?)
      `).run(
        userId,
        'DELETE',
        'PurchaseOrder',
        id,
        `Deleted PO ${po.po_no}`
      );
    })();

    return true;
  }

  /**
   * Reversal-rules Phase 4: void a goods receipt.
   *
   * A receipt added stock (stock_balances), a FIFO cost layer
   * (stock_batches, source_type='GOODS_RECEIPT') and a PURCHASE stock
   * movement, and advanced the PO item received_quantity + status. The
   * void reverses all of these:
   *  - refuses if any batch units from this receipt were already consumed
   *    (sold / transferred / returned) — voiding would corrupt costing;
   *  - draws down stock_balances at the receipt warehouse;
   *  - zeroes the receipt's batch layers (quantity_remaining = 0, retained
   *    for audit — batches are never deleted);
   *  - appends a PURCHASE_RETURN movement referencing the receipt no
   *    (append-only trail; originals untouched);
   *  - voids the receipt's GL group (Dr Inventory / Cr AP posted at
   *    receipt time) so the books match the stock reversal;
   *  - reduces received_quantity and recomputes PO status;
   *  - stamps voided_at / voided_by / void_reason (idempotency guard).
   */
  static voidGoodsReceipt(
    data: { receiptId: number; reason?: string },
    userId: number,
    db: Database.Database
  ): GoodsReceipt {
    const run = db.transaction(() => {
      const receipt = db.prepare(`
        SELECT gr.*, po.po_no
        FROM goods_receipts gr
        JOIN purchase_orders po ON gr.po_id = po.id
        WHERE gr.id = ?
      `).get(data.receiptId) as (GoodsReceipt & { po_no: string }) | undefined;

      if (!receipt) {
        throw new Error('Goods receipt not found');
      }
      if (receipt.voided_at) {
        throw new Error(`Goods receipt ${receipt.receipt_no} is already voided`);
      }
      assertNoPartyAdjustment(db, 'purchase_order', receipt.po_id);

      // Period guard (PUR-003): voiding un-posts GL 1200/2000 and the stock
      // reversal — refused when the receipt is dated in a closed period.
      AccountingService.assertPeriodNotClosed(
        db,
        receipt.receipt_date,
        `Goods receipt ${receipt.receipt_no} void`
      );

      const items = db.prepare(`
        SELECT gri.id, gri.po_item_id, gri.item_id, gri.received_quantity,
               poi.unit_price
        FROM goods_receipt_items gri
        JOIN purchase_order_items poi ON gri.po_item_id = poi.id
        WHERE gri.receipt_id = ?
      `).all(data.receiptId) as Array<{
        id: number; po_item_id: number; item_id: number;
        received_quantity: number; unit_price: number;
      }>;

      if (items.length === 0) {
        throw new Error(`Goods receipt ${receipt.receipt_no} has no items — cannot void`);
      }

      let totalQuantity = 0;
      let totalAmount = 0;

      const reverseGoodsReceiptItem = (item: typeof items[number]): void => {
        // Refuse if any of this receipt's batch layers were consumed.
        const batches = db.prepare(`
          SELECT id, quantity_original, quantity_remaining FROM stock_batches
          WHERE source_type = 'GOODS_RECEIPT' AND source_id = ?
        `).all(item.id) as Array<{ id: number; quantity_original: number; quantity_remaining: number }>;

        for (const batch of batches) {
          if (roundQty(Number(batch.quantity_remaining)) < roundQty(Number(batch.quantity_original)) - qtyEpsilon()) {
            throw new Error(
              `Cannot void receipt ${receipt.receipt_no}: units from this receipt were already consumed ` +
              `(batch ${batch.id} has ${roundQty(Number(batch.quantity_remaining))} of ${roundQty(Number(batch.quantity_original))} remaining)`
            );
          }
        }

        // Zero the batch layers (retained for audit).
        for (const batch of batches) {
          db.prepare(`UPDATE stock_batches SET quantity_remaining = 0 WHERE id = ?`).run(batch.id);
          // BUG-013: the location rows are a peer source, not a mirror. Zeroing
          // only the batch leaves the location row claiming stock that no
          // longer exists, so a flag-on sale would offer phantom units.
          db.prepare(`
            UPDATE batch_stock_by_location
            SET quantity_physical = 0, quantity_reserved = 0
            WHERE batch_id = ?
          `).run(batch.id);
        }

        // Draw down stock balance at the receipt warehouse.
        db.prepare(`
          UPDATE stock_balances
          SET quantity_physical = quantity_physical - ?, last_updated = CURRENT_TIMESTAMP
          WHERE item_id = ? AND warehouse_id = ?
        `).run(item.received_quantity, item.item_id, receipt.warehouse_id);

        // Append-only reversal movement.
        const movementNo = StockMovementModel.generateMovementNo(db);
        db.prepare(`
          INSERT INTO stock_movements (
            movement_no, item_id, warehouse_id, movement_type,
            quantity, unit_cost, reference_doctype, reference_docno,
            remarks, movement_date, created_by
          ) VALUES (?, ?, ?, 'PURCHASE_RETURN', ?, ?, 'GOODS_RECEIPT_VOID', ?, ?, ?, ?)
        `).run(
          movementNo,
          item.item_id,
          receipt.warehouse_id,
          -item.received_quantity,
          item.unit_price,
          receipt.receipt_no,
          `Receipt ${receipt.receipt_no} voided${data.reason ? `: ${data.reason}` : ''}`,
          new Date().toISOString().split('T')[0],
          userId
        );

        // Roll back the PO item's received_quantity.
        db.prepare(`
          UPDATE purchase_order_items
          SET received_quantity = MAX(0, received_quantity - ?)
          WHERE id = ?
        `).run(item.received_quantity, item.po_item_id);

        totalQuantity += item.received_quantity;
        totalAmount += roundQty(item.received_quantity * item.unit_price);
      };
      for (const item of items) {
        reverseGoodsReceiptItem(item);
      }

      // Recompute PO status (mirrors addReceipt).
      const newStatus = this.calculateStatus(receipt.po_id, db);
      db.prepare(`
        UPDATE purchase_orders
        SET status = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(newStatus, receipt.po_id);

      // Rebuild item current_stock from balances.
      for (const item of items) {
        StockMovementModel.refreshItemStockMirror(item.item_id, db);
      }

      // Void the receipt's own GL group (Dr Inventory / Cr AP posted at
      // receipt time) so the books follow the stock reversal. Canonical
      // void: lines stay in the ledger, voided = 1. A receipt predating
      // receipt-time posting has no GOODS_RECEIPT group and this is a
      // no-op.
      AccountingService.voidJournalLinesByReference(db, 'GOODS_RECEIPT', data.receiptId, {
        voidedBy: userId,
        voidReason: data.reason,
      });

      // ACC-16: void the receipt's supplier-ledger credit as well so the
      // subledger follows the GL reversal (mirrors the GOODS_RECEIPT GL
      // group void above). Same canonical void the purchase-void path
      // uses (ledgerUtils.reverseLedgerEntry).
      {
        const slRow = db.prepare(`
          SELECT id, supplier_id FROM supplier_ledger
          WHERE transaction_type = 'GOODS_RECEIPT' AND reference_no = ? AND voided = 0
        `).get(receipt.receipt_no) as { id: number; supplier_id: number } | undefined;
        if (slRow) {
          // Pure void (not a move): mark the row voided so it drops out of
          // balances — no reversal row, the receipt simply never happened.
          db.prepare(`UPDATE supplier_ledger SET voided = 1 WHERE id = ?`).run(slRow.id);
          SupplierLedgerModel.rebuildBalances(slRow.supplier_id, db);
        }
      }

      // Stamp the void (idempotency marker) and log activity.
      db.prepare(`
        UPDATE goods_receipts
        SET voided_at = CURRENT_TIMESTAMP, voided_by = ?, void_reason = ?
        WHERE id = ?
      `).run(userId, data.reason || null, data.receiptId);

      db.prepare(`
        INSERT INTO activity_log (user_id, action, entity_type, entity_id, description)
        VALUES (?, ?, ?, ?, ?)
      `).run(
        userId,
        'VOID',
        'GoodsReceipt',
        data.receiptId,
        `Voided receipt ${receipt.receipt_no} against PO ${receipt.po_no}: ${totalQuantity} units, ${totalAmount.toFixed(2)} reversed`
      );

      return this.getReceipts(receipt.po_id, db).find((r) => r.id === data.receiptId) as GoodsReceipt;
    });

    return run();
  }

  static getReceipts(poId: number, db: Database.Database): GoodsReceipt[] {
    return db.prepare(`
      SELECT
        gr.*,
        w.warehouse_name,
        u.username as created_by_username,
        COALESCE(SUM(gri.received_quantity), 0) as total_quantity,
        COALESCE(SUM(ROUND(gri.received_quantity * poi.unit_price, 2) + gri.input_tax_amount), 0) as total_amount,
        COALESCE(SUM(gri.input_tax_amount), 0) as input_tax_amount
      FROM goods_receipts gr
      LEFT JOIN warehouses w ON gr.warehouse_id = w.id
      JOIN users u ON gr.created_by = u.id
      LEFT JOIN goods_receipt_items gri ON gr.id = gri.receipt_id
      LEFT JOIN purchase_order_items poi ON gri.po_item_id = poi.id
      WHERE gr.po_id = ?
      GROUP BY gr.id
      ORDER BY gr.receipt_date DESC, gr.created_at DESC
    `).all(poId) as GoodsReceipt[];
  }

  /**
   * Payments allocated to this PO (`po_allocations`) — the payment
   * header joined with the per-PO allocation amount, newest first.
   * Mirrors `InvoiceModel.getPayments`; the client renders these as the
   * PO's payment history.
   */
  static getPayments(poId: number, db: Database.Database): Array<{
    id: number; payment_no: string; payment_date: string;
    payment_method: string; reference_no: string; notes: string; amount: number;
  }> {
    const rows = db.prepare(`
      SELECT p.id, p.payment_no, p.payment_date, p.payment_method,
             p.reference_no, p.notes, pa.amount
      FROM po_allocations pa JOIN payments p ON pa.payment_id = p.id
      WHERE pa.po_id = ? AND pa.voided_at IS NULL ORDER BY p.payment_date DESC, p.id DESC
    `).all(poId) as Array<{
      id: number; payment_no: string; payment_date: string;
      payment_method: string; reference_no: string; notes: string; amount: number;
    }>;
    appendAdjustmentSettlements(db, rows, { kind: 'purchase_order', id: poId });
    return rows;
  }

  static addReceipt(data: CreateGoodsReceiptDTO, userId: number, db: Database.Database): GoodsReceipt {
    const { po_id, receipt_date, warehouse_id, remarks, items } = data;

    if (!items || items.length === 0) {
      throw new Error('At least one item must be received');
    }

    const po = this.getById(po_id, db);

    if (!po) {
      throw new Error('Purchase Order not found');
    }

    if (po.status === 'Draft' || po.status === 'Cancelled') {
      throw new Error('Cannot receive items for Draft or Cancelled Purchase Orders');
    }

    // PUR-013: the batch, the stock movement and the balance all use the
    // RECEIPT's warehouse, so accepting a receipt into a different warehouse
    // silently moves stock somewhere the PO never authorised. Measured: PO
    // warehouse 8, receipt warehouse 9, accepted with no error.
    //
    // Only a PO that NAMED a warehouse can mismatch. A NULL po.warehouse_id
    // authorises no particular warehouse, so the receipt's is the only
    // available choice — treating that as a mismatch would block every
    // receipt against a warehouse-less PO.
    if (po.warehouse_id != null && warehouse_id !== po.warehouse_id) {
      throw new BusinessRuleError(
        400,
        `Receipt warehouse (${warehouse_id}) does not match Purchase Order warehouse (${po.warehouse_id})`,
      );
    }

    const transaction = db.transaction(() => {
      // Validate quantities
      for (const receiptItem of items) {
        // PUR-012: the upper bound alone let zero and negative through. Zero
        // created four zero-valued rows and no GL entry, silently; negative was
        // caught only by a table CHECK, surfacing as a 500 carrying the raw
        // SQLite message. The HTTP surface was protected by the controller, so
        // this only bit non-HTTP callers — which is exactly why the guard
        // belongs at the model, not only at the edge.
        if (!(receiptItem.received_quantity > 0)) {
          throw new BusinessRuleError(
            400,
            `Received quantity must be greater than 0 (got ${receiptItem.received_quantity})`,
          );
        }

        const poItem = db.prepare(`
          SELECT * FROM purchase_order_items WHERE id = ?
        `).get(receiptItem.po_item_id) as { po_id: number; quantity: number; received_quantity: number; item_id: number };

        if (!poItem) {
          throw new Error('Purchase Order Item not found');
        }

        const pending = roundQty(poItem.quantity - poItem.received_quantity);
        if (receiptItem.received_quantity > pending) {
          throw new Error(`Cannot receive more than pending quantity (${pending})`);
        }
      }

      // Generate receipt number
      const receiptNo = this.generateReceiptNo(db);

      // Insert goods receipt
      const receiptStmt = db.prepare(`
        INSERT INTO goods_receipts (
          receipt_no, po_id, receipt_date, warehouse_id, remarks, created_by
        ) VALUES (?, ?, ?, ?, ?, ?)
      `);

      const receiptResult = receiptStmt.run(
        receiptNo,
        po_id,
        receipt_date,
        warehouse_id,
        remarks || null,
        userId
      );

      const receiptId = receiptResult.lastInsertRowid as number;

      // Insert receipt items and update PO items
      const receiptItemStmt = db.prepare(`
        INSERT INTO goods_receipt_items (receipt_id, po_item_id, item_id, received_quantity, input_tax_amount)
        VALUES (?, ?, ?, ?, ?)
      `);

      let totalQuantity = 0;
      let totalAmount = 0;
      let totalInputTax = 0;

      const postGoodsReceiptItem = (receiptItem: typeof items[number]): void => {
        const poItem = db.prepare(`
          SELECT * FROM purchase_order_items WHERE id = ?
        `).get(receiptItem.po_item_id) as { po_id: number; item_id: number; quantity: number; received_quantity: number; unit_price: number; input_tax_amount: number; expiry_date?: string | null };

        const previousTax = (db.prepare(`SELECT COALESCE(SUM(i.input_tax_amount), 0) AS amount
          FROM goods_receipt_items i JOIN goods_receipts r ON r.id = i.receipt_id
          WHERE i.po_item_id = ? AND r.voided_at IS NULL`).get(receiptItem.po_item_id) as { amount: number }).amount;
        const remainingTax = Math.max(0, roundCurrency(poItem.input_tax_amount - previousTax));
        const receiptTax = roundQty(poItem.quantity - poItem.received_quantity - receiptItem.received_quantity) === 0
          ? remainingTax : Math.min(remainingTax, roundCurrency(poItem.input_tax_amount * receiptItem.received_quantity / poItem.quantity));
        totalInputTax = addCurrency(totalInputTax, receiptTax);
        const receiptItemResult = receiptItemStmt.run(receiptId, receiptItem.po_item_id, poItem.item_id, receiptItem.received_quantity, receiptTax);
        const receiptItemId = receiptItemResult.lastInsertRowid as number;

        // Update PO item received_quantity
        const newReceived = roundQty(poItem.received_quantity + receiptItem.received_quantity);
        db.prepare(`
          UPDATE purchase_order_items
          SET received_quantity = ?
          WHERE id = ?
        `).run(newReceived, receiptItem.po_item_id);

        // Batch costing: create a cost layer for the received stock so
        // batch-based valuation (dashboard stock value, stock valuation
        // report, balance sheet) actually sees PO-received goods. Without
        // this, receipts added stock to stock_balances but no stock_batches
        // row, so the received value was invisible to every batch-based
        // figure.
        // ACCT-006 D4: same retroactivity rule as a direct purchase — a
        // receipt dated before an existing movement would reorder FIFO under
        // sales already posted.
        assertInboundDateNotRetroactive(db, {
          itemId: poItem.item_id,
          warehouseId: warehouse_id,
          effectiveDate: receipt_date,
          documentLabel: `Goods receipt dated ${receipt_date}`,
        });
        const batchNo = this.generateBatchNo(db);
        const batchResult = db.prepare(`
          INSERT INTO stock_batches (
            batch_no, item_id, warehouse_id, source_type,
            source_id, quantity_original, quantity_remaining,
            unit_cost, received_date, expiry_date
          ) VALUES (?, ?, ?, 'GOODS_RECEIPT', ?, ?, ?, ?, ?, ?)
        `).run(
          batchNo,
          poItem.item_id,
          warehouse_id,
          receiptItemId,
          receiptItem.received_quantity,
          receiptItem.received_quantity,
          poItem.unit_price,
          receipt_date,
          ItemModel.batchExpiryDate(db, poItem.item_id, poItem.expiry_date)
        );
        const batchId = batchResult.lastInsertRowid as number;
        // BUG-013: a goods-receipt batch must get its location row too, or the
        // flag-on sellable query cannot see it.
        StockMovementModel.syncBatchStockByLocationForNewBatch(
          batchId, warehouse_id, receiptItem.received_quantity, db,
        );

        // Create stock movement using atomic movement number generation
        const movementNo = StockMovementModel.generateMovementNo(db);
        const movementResult = db.prepare(`
          INSERT INTO stock_movements (
            movement_no, item_id, warehouse_id, movement_type,
            quantity, unit_cost, reference_doctype, reference_docno,
            remarks, movement_date, created_by, batch_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          movementNo,
          poItem.item_id,
          warehouse_id,
          'PURCHASE',
          receiptItem.received_quantity,
          poItem.unit_price,
          'GOODS_RECEIPT',
          receiptNo,
          `Receipt ${receiptNo} against PO ${po.po_no}`,
          receipt_date,
          userId,
          batchId
        );
        const movementId = movementResult.lastInsertRowid as number;

        // Stamp the financial columns so the movement is not mistaken for
        // an unposted one by a later backfill (mirrors Purchase.ts).
        const movementValue = roundCurrency(receiptItem.received_quantity * poItem.unit_price);
        db.prepare(`
          UPDATE stock_movements
          SET financial_posted = 1, financial_value = ?
          WHERE id = ?
        `).run(movementValue, movementId);

        // Update stock balance
        const existingBalance = db.prepare(`
          SELECT * FROM stock_balances
          WHERE item_id = ? AND warehouse_id = ?
         `).get(poItem.item_id, warehouse_id) as StockBalance | undefined;

        if (existingBalance) {
          db.prepare(`
            UPDATE stock_balances
            SET quantity_physical = quantity_physical + ?, last_updated = CURRENT_TIMESTAMP
            WHERE item_id = ? AND warehouse_id = ?
          `).run(receiptItem.received_quantity, poItem.item_id, warehouse_id);
        } else {
          db.prepare(`
            INSERT INTO stock_balances (item_id, warehouse_id, quantity_physical)
            VALUES (?, ?, ?)
          `).run(poItem.item_id, warehouse_id, receiptItem.received_quantity);
        }

        // S-3: refresh the extension mirror after the stock_balances row and
        // the bin row (seeded by syncBatchStockByLocationForNewBatch above)
        // both exist. Ungated; the flag selects reads only.
        StockMovementModel.syncStockBalancesExtension(poItem.item_id, warehouse_id, db);

        totalQuantity += receiptItem.received_quantity;
        totalAmount += roundQty(receiptItem.received_quantity * poItem.unit_price);
      };
      for (const receiptItem of items) {
        postGoodsReceiptItem(receiptItem);
      }

      // GL posting (PO receipt completeness): Dr 1200 Inventory Asset /
      // Cr 2000 AP for the value that actually arrived, keyed to this
      // receipt so a void removes exactly this group. Posted at receipt
      // time (not PO submit) because only received goods are real
      // inventory and a real payable — the rest of the PO is still an
      // unfulfilled commitment. Partial receipts post partial value;
      // repeated receipts are additive, each under its own receipt id.
      const postedAmount = roundCurrency(totalAmount);
      if (postedAmount > 0 || totalInputTax > 0) {
        AccountingService.postGoodsReceiptEntry(db, {
          receiptId,
          receiptNo,
          poNo: po.po_no,
          amount: postedAmount,
          inputTaxAmount: totalInputTax,
          receiptDate: receipt_date,
          userId,
        });

        // ACC-16: the receipt — not the submission — creates the real
        // liability, so the supplier ledger is credited here in lockstep
        // with the GL AP credit. This keeps GL 2000 == supplier balances
        // at every instant (the old submission debit broke that identity;
        // a direct purchase does the same via Purchase.recordPurchase).
        if (po.supplier_id) {
          // The supplier ledger is DEBIT-normal (debit = we owe more), so
          // the receipt debits it while the GL AP credit posts in
          // parallel; the later supplier payment credits the ledger and
          // debits GL AP. The two ledgers move in lockstep.
          SupplierLedgerModel.createEntry({
            supplier_id: po.supplier_id,
            transaction_date: receipt_date,
            transaction_type: 'GOODS_RECEIPT',
            reference_no: receiptNo,
            debit: addCurrency(postedAmount, totalInputTax),
            credit: 0,
            description: `Goods receipt ${receiptNo} against PO ${po.po_no}`,
          }, db);
          SupplierLedgerModel.rebuildBalances(po.supplier_id, db);
        }
      }

      // Update item current_stock
      for (const receiptItem of items) {
        const poItem = db.prepare(`
          SELECT item_id FROM purchase_order_items WHERE id = ?
        `).get(receiptItem.po_item_id) as { item_id: number };

        StockMovementModel.refreshItemStockMirror(poItem.item_id, db);
      }

      // Calculate and update PO status
      const newStatus = this.calculateStatus(po_id, db);
      if (newStatus !== po.status) {
        db.prepare(`
          UPDATE purchase_orders
          SET status = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(newStatus, po_id);
      }

      // Log activity
      db.prepare(`
        INSERT INTO activity_log (user_id, action, entity_type, entity_id, description)
        VALUES (?, ?, ?, ?, ?)
      `).run(
        userId,
        'CREATE',
        'GoodsReceipt',
        receiptId,
        `Recorded receipt ${receiptNo}: ${totalQuantity} units, ${totalAmount.toFixed(2)} total`
      );

      return db.prepare(`
        SELECT
          gr.*,
          w.warehouse_name,
          u.username as created_by_username
        FROM goods_receipts gr
        LEFT JOIN warehouses w ON gr.warehouse_id = w.id
        JOIN users u ON gr.created_by = u.id
        WHERE gr.id = ?
      `).get(receiptId) as GoodsReceipt;
    });

    return transaction();
  }

  static generateReceiptNo(db: Database.Database): string {
    return generateDocNo(db, 'GR');
  }

  static calculateStatus(poId: number, db: Database.Database): string {
    const result = db.prepare(`
      SELECT
        COUNT(*) as total_items,
        SUM(CASE WHEN received_quantity > 0 THEN 1 ELSE 0 END) as items_received,
        SUM(CASE WHEN received_quantity >= quantity THEN 1 ELSE 0 END) as items_completed
      FROM purchase_order_items
      WHERE po_id = ?
    `).get(poId) as { total_items: number; items_received: number; items_completed: number };

    if (result.items_completed === result.total_items) {
      return 'Completed';
    } else if (result.items_received > 0) {
      return 'Partially Received';
    } else {
      return 'Submitted'; // Default if not Draft
    }
  }

  /**
   * Supplier PO summary (supplier Overview cards). Optional inclusive
   * `po_date` bounds mirror the PO list filter (getAll: `po.po_date >= ?` /
   * `<= ?`). Aggregation behavior is preserved byte-for-byte: totals count
   * every status (incl. Draft/Cancelled), buckets cover only the four live
   * statuses — the range only narrows which rows feed both.
   */
  static getSummaryBySupplier(supplierId: number, db: Database.Database, opts: { startDate?: string; endDate?: string } = {}) {
    const conditions = ['supplier_id = ?'];
    const params: Array<string | number> = [supplierId];
    if (opts.startDate) {
      conditions.push('po_date >= ?');
      params.push(opts.startDate);
    }
    if (opts.endDate) {
      conditions.push('po_date <= ?');
      params.push(opts.endDate);
    }
    return db.prepare(`
      SELECT
        COUNT(*) as total_pos,
        SUM(CASE WHEN status = 'Draft' THEN 1 ELSE 0 END) as draft_pos,
        SUM(CASE WHEN status = 'Submitted' THEN 1 ELSE 0 END) as submitted_pos,
        SUM(CASE WHEN status = 'Partially Received' THEN 1 ELSE 0 END) as partially_received_pos,
        SUM(CASE WHEN status = 'Completed' THEN 1 ELSE 0 END) as completed_pos,
        SUM(total_amount) as total_value
      FROM purchase_orders
      WHERE ${conditions.join(' AND ')}
    `).get(...params);
  }

  static getPendingOrders(db: Database.Database): PurchaseOrder[] {
    return this.getAll({ status: 'Submitted', limit: 1000 }, db).rows;
  }
}

// Import SupplierLedgerModel at the bottom to avoid circular dependency
import SupplierLedgerModel from './SupplierLedger';
import { SqlParam } from '../utils/sqlTypes';

export default PurchaseOrderModel;
