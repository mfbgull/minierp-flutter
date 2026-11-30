import Database from 'better-sqlite3';
import StockMovementModel from './StockMovement';
import SupplierLedgerModel from './SupplierLedger';
import SupplierRefundModel from './SupplierRefund';
import { SupplierRefundClaimModel } from './SupplierRefundClaim';
import AccountingService from '../services/accountingService';
import { generateDocNo } from '../utils/sequence';
import { sanitizeSortParams, PURCHASE_RETURN_HEADER_SORT_COLUMNS } from '../utils/sqlSanitizer';
import { isFeatureEnabled } from '../utils/featureFlags';
import { roundQty } from '../utils/quantity';
import { addCurrency, roundCurrency } from '../utils/currency';
import { SqlParam } from '../utils/sqlTypes';
import { BusinessRuleError } from '../utils/businessRuleError';
import {
  claimIdempotencyKey,
  hashRequestPayload,
  startRequiredIdempotentRequest,
} from '../utils/idempotency';

const PURCHASE_RETURN_CREATE_SCOPE = 'purchase-returns.create';

export type PurchaseReturnHeaders = Record<string, unknown> | undefined;

/**
 * PurchaseReturnModel — the redesigned, first-class purchase return document.
 *
 * Replaces the old "return = negative stock movement" model. A return is now a
 * header (`purchase_returns`) + lines (`purchase_return_items`), linked to its
 * negative stock movement(s) via `stock_movements.purchase_return_id`, and —
 * when posted — to a supplier `credit_notes` document + supplier ledger entry.
 *
 * Source documents:
 *   - `PURCHASE` (source_type) → direct purchase row (`purchases.id`)
 *   - `PURCHASE_ORDER` (source_type) → PO line (`purchase_order_items.id`)
 *
 * Returnable quantity per line:
 *   - direct purchase: `purchases.quantity - returned_quantity`
 *   - PO line:         `purchase_order_items.received_quantity - returned_quantity`
 *
 * GL posting reuses AccountingService.postPurchaseReturnEntry (Dr AP / Cr
 * Inventory) with reference_id = purchase_returns.id so void can reverse it;
 * supplier credit is a dedicated credit_notes row + supplier_ledger entry.
 */

interface CreatePurchaseReturnItemDTO {
  source_item_id: number;   // purchases.id | purchase_order_items.id
  quantity: number;         // positive magnitude
  unit_cost?: number;       // optional echo — must agree across duplicates (PRET-01)
}

export interface CreatePurchaseReturnDTO {
  return_date: string;      // YYYY-MM-DD (user-selectable)
  source_type: 'PURCHASE' | 'PURCHASE_ORDER';
  source_id: number;
  warehouse_id: number;     // restock target — the warehouse stock is removed from
  reason?: string;
  // PRET-06 (task 4.5): required when returning goods whose value exceeds
  // what is still owed — 'credit_on_account' | 'refund_expected'.
  disposition?: string;
  items: CreatePurchaseReturnItemDTO[];
}

export interface PurchaseReturnItemRow {
  id: number;
  purchase_return_id: number;
  source_item_id: number | null;
  item_id: number;
  item_name: string;
  item_code?: string;
  unit_of_measure?: string;
  unit_cost: number;
  quantity: number;
  amount: number;
  input_tax_amount: number;
}

export interface PurchaseReturnHeaderRow {
  id: number;
  return_no: string;
  return_date: string;
  return_type: 'PURCHASE_RETURN' | 'PO_RETURN';
  source_type: string;
  source_id: number | null;
  source_no: string;
  warehouse_id: number;
  warehouse_code?: string;
  warehouse_name?: string;
  reason: string | null;
  status: string;
  total_qty: number;
  total_amount: number;
  input_tax_amount: number;
  credit_note_id: number | null;
  credit_no?: string | null;
  voided_at: string | null;
  voided_by: number | null;
  voided_reason: string | null;
  created_by: number | null;
  created_by_username?: string;
  created_at: string;
  line_count?: number;
  items?: PurchaseReturnItemRow[];
}

interface ReturnFilters {
  search?: string;
  start_date?: string;
  end_date?: string;
  type?: string;
  status?: string;
  warehouse_id?: number;
  sortBy?: string;
  sortOrder?: string;
  page?: number;
  limit?: number;
}

interface PaginatedReturns {
  rows: PurchaseReturnHeaderRow[];
  total: number;
  pageNum: number;
  limitNum: number;
}

// Whitelisted sort columns → qualified SQL column (the warehouse/user/credit
// note joins make bare names ambiguous).
const RETURN_SORT_COLUMN_MAP: Record<string, string> = {
  return_no: 'pr.return_no',
  return_date: 'pr.return_date',
  source_no: 'pr.source_no',
  total_amount: 'pr.total_amount',
  status: 'pr.status',
  warehouse_name: 'w.warehouse_name',
  created_at: 'pr.created_at',
};

const HEADER_SELECT = `
  SELECT
    pr.*,
    w.warehouse_code,
    w.warehouse_name,
    u.username as created_by_username,
    cn.credit_no,
    (SELECT COUNT(*) FROM purchase_return_items pri WHERE pri.purchase_return_id = pr.id) as line_count
  FROM purchase_returns pr
  JOIN warehouses w ON pr.warehouse_id = w.id
  LEFT JOIN users u ON pr.created_by = u.id
  LEFT JOIN credit_notes cn ON cn.id = pr.credit_note_id
`;

type PurchaseReturnLine = {
  source_item_id: number;
  item_id: number;
  item_name: string;
  unit_cost: number;
  quantity: number;
  amount: number;
  input_tax_amount: number;
};

type AggregatedReturnLine = { quantity: number; unit_cost: number };

/**
 * PRET-01 (task 4.1): aggregate duplicate lines for the same source item
 * BEFORE validating — each line previously validated against the same
 * pre-request returned_quantity, so duplicates over-returned.
 */
function aggregateReturnLines(
  items: CreatePurchaseReturnItemDTO[]
): Map<number, AggregatedReturnLine> {
  const aggregated = new Map<number, AggregatedReturnLine>();
  for (const line of items) {
    if (!line.quantity || line.quantity <= 0) {
      throw new Error('Return quantity must be positive');
    }
    if (!line.source_item_id) throw new Error('source_item_id is required');
    const key = Number(line.source_item_id);
    const entry = aggregated.get(key);
    if (entry) {
      // Duplicate lines for the same source item must price identically.
      if (Math.abs(Number(line.unit_cost ?? 0) - entry.unit_cost) > 0.001) {
        throw new Error(
          `Conflicting unit costs for source item ${key}: ${entry.unit_cost} vs ${line.unit_cost}`
        );
      }
      entry.quantity += line.quantity;
    } else {
      aggregated.set(key, { quantity: line.quantity, unit_cost: Number(line.unit_cost ?? 0) });
    }
  }
  return aggregated;
}

/**
 * Validate one aggregated line against its PURCHASE source line and price it.
 * The input tax is the purchase line's tax net of what earlier posted
 * returns already took, prorated when the return is partial.
 */
function validatePurchaseSourceLine(
  db: Database.Database,
  sourceId: number,
  sourceItemId: number,
  agg: AggregatedReturnLine,
  returnDate: string
): PurchaseReturnLine {
  const purchase = db.prepare(`
    SELECT p.*, i.item_name
    FROM purchases p JOIN items i ON p.item_id = i.id
    WHERE p.id = ?
  `).get(sourceItemId) as {
    id: number; item_id: number; item_name: string;
    quantity: number; unit_cost: number; returned_quantity: number; input_tax_amount: number; purchase_date: string;
  } | undefined;
  if (!purchase) throw new Error(`Purchase line ${sourceItemId} not found`);
  if (returnDate < purchase.purchase_date) throw new BusinessRuleError(400, 'Return cannot precede its source purchase');
  if (purchase.id !== sourceId) {
    throw new Error(`Purchase ${sourceItemId} does not belong to source ${sourceId}`);
  }

  const returned = purchase.returned_quantity || 0;
  const returnable = roundQty(purchase.quantity - returned);
  const returnQty = roundQty(agg.quantity);
  if (returnQty > returnable) {
    throw new Error(
      `Return quantity (${returnQty}) exceeds remaining available (${returnable}) ` +
      `for purchase ${purchase.id}`
    );
  }

  const amount = roundCurrency(agg.quantity * purchase.unit_cost);
  const priorTax = db.prepare(`SELECT COALESCE(SUM(i.input_tax_amount), 0) AS amount
    FROM purchase_return_items i JOIN purchase_returns r ON r.id = i.purchase_return_id
    WHERE r.source_type = 'PURCHASE' AND r.source_id = ? AND r.status = 'POSTED' AND i.source_item_id = ?
  `).get(purchase.id, purchase.id) as { amount: number };
  const remainingTax = Math.max(0, roundCurrency(purchase.input_tax_amount - priorTax.amount));
  const tax = roundQty(returnQty - returnable) === 0 ? remainingTax
    : Math.min(remainingTax, roundCurrency(purchase.input_tax_amount * returnQty / purchase.quantity));

  return {
    source_item_id: purchase.id,
    item_id: purchase.item_id,
    item_name: purchase.item_name,
    unit_cost: purchase.unit_cost,
    quantity: agg.quantity,
    amount,
    input_tax_amount: tax,
  };
}

/**
 * Validate one aggregated line against its PURCHASE_ORDER source line
 * (a purchase_order_items.id) and price it.
 */
function validatePurchaseOrderSourceLine(
  db: Database.Database,
  sourceId: number,
  sourceItemId: number,
  agg: AggregatedReturnLine,
  returnDate: string
): PurchaseReturnLine {
  const poItem = db.prepare(`
    SELECT poi.*, i.item_name
    FROM purchase_order_items poi JOIN items i ON poi.item_id = i.id
    WHERE poi.id = ?
  `).get(sourceItemId) as {
    id: number; po_id: number; item_id: number; item_name: string;
    received_quantity: number; returned_quantity: number; unit_price: number;
  } | undefined;
  if (!poItem) throw new Error(`PO line ${sourceItemId} not found`);
  if (poItem.po_id !== sourceId) {
    throw new Error(`PO line ${sourceItemId} does not belong to PO ${sourceId}`);
  }

  const returned = poItem.returned_quantity || 0;
  const netReceived = roundQty((poItem.received_quantity || 0) - returned);
  const returnQty = roundQty(agg.quantity);
  if (returnQty > netReceived) {
    throw new Error(
      `Return quantity (${returnQty}) exceeds net received quantity ` +
      `(${netReceived}) for PO line ${poItem.id}`
    );
  }
  const eligible = db.prepare(`SELECT COALESCE(SUM(i.received_quantity),0) AS quantity
    FROM goods_receipt_items i JOIN goods_receipts r ON r.id=i.receipt_id
    WHERE i.po_item_id=? AND r.voided_at IS NULL AND r.receipt_date<=?`).get(poItem.id, returnDate) as { quantity: number };
  if (roundQty(agg.quantity + returned) > roundQty(eligible.quantity)) {
    throw new BusinessRuleError(400, 'Return quantity exceeds goods received as of the return date');
  }

  const amount = roundCurrency(agg.quantity * poItem.unit_price);
  const receivedTax = (db.prepare(`SELECT COALESCE(SUM(i.input_tax_amount), 0) AS amount
    FROM goods_receipt_items i JOIN goods_receipts r ON r.id = i.receipt_id
    WHERE i.po_item_id = ? AND r.voided_at IS NULL`).get(poItem.id) as { amount: number }).amount;
  const priorTax = (db.prepare(`SELECT COALESCE(SUM(i.input_tax_amount), 0) AS amount
    FROM purchase_return_items i JOIN purchase_returns r ON r.id = i.purchase_return_id
    WHERE r.source_type = 'PURCHASE_ORDER' AND r.source_id = ? AND r.status = 'POSTED' AND i.source_item_id = ?
  `).get(sourceId, poItem.id) as { amount: number }).amount;
  const remainingTax = Math.max(0, roundCurrency(receivedTax - priorTax));
  const tax = roundQty(returnQty - netReceived) === 0 ? remainingTax
    : Math.min(remainingTax, roundCurrency(remainingTax * returnQty / netReceived));

  return {
    source_item_id: poItem.id,
    item_id: poItem.item_id,
    item_name: poItem.item_name,
    unit_cost: poItem.unit_price,
    quantity: agg.quantity,
    amount,
    input_tax_amount: tax,
  };
}

type BatchDraw = { batchId: number; quantity: number; locationId: number | null };

/**
 * PRET-02 (task 4.2): consume the SOURCE DOCUMENT's own batch, not
 * FIFO-oldest layers — returning goods must deplete the batch they
 * came from at their own cost. Short coverage is an error: never
 * silently under-consume while recording a full return.
 */
function drawFromSourceBatches(
  db: Database.Database,
  line: PurchaseReturnLine,
  sourceType: 'PURCHASE' | 'PURCHASE_ORDER',
  warehouseId: number,
  batchLocationsEnabled: boolean
): BatchDraw[] {
  const batchDraws: BatchDraw[] = [];
  const sourceBatchIds: number[] =
    sourceType === 'PURCHASE'
      ? (
          db.prepare(`
            SELECT sb.id FROM stock_batches sb
            WHERE sb.source_type = 'PURCHASE' AND sb.source_id = ?
              AND sb.item_id = ? AND sb.quantity_remaining > 0
              AND EXISTS (SELECT 1 FROM batch_stock_by_location bsl
                          JOIN locations l ON l.id = bsl.location_id
                          WHERE bsl.batch_id = sb.id AND l.warehouse_id = ?)
            ORDER BY sb.id
          `).all(line.source_item_id, line.item_id, warehouseId) as { id: number }[]
        ).map((r) => r.id)
      : (
          db.prepare(`
            SELECT sb.id FROM stock_batches sb
            JOIN goods_receipt_items gri ON gri.id = sb.source_id
            WHERE sb.source_type = 'GOODS_RECEIPT'
              AND gri.po_item_id = ?
              AND sb.item_id = ?
              AND sb.quantity_remaining > 0
              AND EXISTS (SELECT 1 FROM batch_stock_by_location bsl
                          JOIN locations l ON l.id = bsl.location_id
                          WHERE bsl.batch_id = sb.id AND l.warehouse_id = ?)
            ORDER BY sb.id
          `).all(line.source_item_id, line.item_id, warehouseId) as { id: number }[]
        ).map((r) => r.id);

  const coverage = sourceBatchIds.reduce((sum, id) => {
    const row = db.prepare(`SELECT quantity_remaining FROM stock_batches WHERE id = ?`).get(id) as
      | { quantity_remaining: number }
      | undefined;
    return roundQty(sum + (row ? Number(row.quantity_remaining) : 0));
  }, 0);

  if (sourceBatchIds.length === 0 || coverage < roundQty(line.quantity)) {
    throw new Error(
      `Insufficient stock in the source batch for ${line.item_name}: ` +
      `available ${coverage}, required ${roundQty(line.quantity)}. ` +
      `Goods already sold cannot be returned to the supplier.`
    );
  }

  // Draw the return down across the line's own batches, oldest first, so a
  // line received in several partial receipts is fully recoverable.
  let remainingToDraw = roundQty(line.quantity);

  for (const batchId of sourceBatchIds) {
    if (remainingToDraw <= 0) break;

    const batch = db.prepare(`SELECT quantity_remaining FROM stock_batches WHERE id = ?`).get(batchId) as
      | { quantity_remaining: number }
      | undefined;
    if (!batch) continue;

    const take = roundQty(Math.min(remainingToDraw, roundQty(Number(batch.quantity_remaining))));
    if (take <= 0) continue;

    // BUG-014: the bin drain runs on EVERY flag state, so it matches the
    // ungated `UPDATE stock_batches` below. With the flag ON the sweep is
    // strict (it throws when the bins cannot cover) because those bins are
    // authoritative there. With the flag OFF the sweep is best-effort: bins
    // are only a mirror, and a return must not start failing because a legacy
    // batch has no bin rows yet. Any shortfall is left to the DEFAULT-bin
    // helper below.
    const drawSourceBatchLocations = (): void => {
      const locRows = db.prepare(`
        SELECT bsl.id, bsl.quantity_available, bsl.location_id
        FROM batch_stock_by_location bsl
        JOIN locations l ON bsl.location_id = l.id
        WHERE bsl.batch_id = ? AND l.warehouse_id = ?
          AND bsl.quantity_available > 0
        ORDER BY l.created_at ASC, bsl.id ASC
      `).all(batchId, warehouseId) as Array<{ id: number; quantity_available: number; location_id: number }>;

      let locRemaining = take;
      for (const loc of locRows) {
        if (locRemaining <= 0) break;
        const locTake = roundQty(Math.min(locRemaining, roundQty(loc.quantity_available)));
        db.prepare(`
          UPDATE batch_stock_by_location
          SET quantity_physical = quantity_physical - ?
          WHERE id = ?
        `).run(locTake, loc.id);
        locRemaining -= locTake;
      }
      if (locRemaining > 0) {
        if (batchLocationsEnabled) {
          throw new Error(
            `Insufficient batch_stock_by_location for ${line.item_name}: ` +
            `required ${take}, only ${roundQty(take - locRemaining).toFixed(3)} available in source batch locations`
          );
        }
        // Flag OFF: drain the DEFAULT bin by the shortfall, creating it if
        // absent so the mirror still records the removal.
        StockMovementModel.mirrorBatchLocationDelta(batchId, warehouseId, -locRemaining, db);
      }
    };
    drawSourceBatchLocations();

    db.prepare('UPDATE stock_batches SET quantity_remaining = quantity_remaining - ? WHERE id = ?')
      .run(take, batchId);

    remainingToDraw -= take;
    batchDraws.push({ batchId, quantity: take, locationId: null });

    if (batchLocationsEnabled) {
      const consumedLoc = db.prepare(`
        SELECT bsl.location_id FROM batch_stock_by_location bsl
        JOIN locations l ON bsl.location_id = l.id
        WHERE bsl.batch_id = ? AND l.warehouse_id = ?
        ORDER BY l.created_at ASC LIMIT 1
      `).get(batchId, warehouseId) as { location_id: number } | undefined;
      batchDraws[batchDraws.length - 1].locationId = consumedLoc?.location_id ?? null;
    }
  }

  if (roundQty(remainingToDraw) > 0) {
    throw new Error(
      `Insufficient stock in the source batch for ${line.item_name}: ` +
      `short by ${roundQty(remainingToDraw)}. Goods already sold cannot be returned to the supplier.`
    );
  }

  return batchDraws;
}

class PurchaseReturnModel {
  static generateReturnNo(db: Database.Database): string {
    return generateDocNo(db, 'PR');
  }

  static generateCreditNo(db: Database.Database): string {
    return generateDocNo(db, 'CN');
  }

  // ------------------------------------------------------------------
  // Reads
  // ------------------------------------------------------------------

  static getAll(filters: ReturnFilters = {}, db: Database.Database): PaginatedReturns {
    const pageNum = filters.page || 1;
    const limitNum = filters.limit || 10;

    const conditions: string[] = [];
    const params: SqlParam[] = [];

    if (filters.search) {
      conditions.push(
        `(pr.return_no LIKE ? OR pr.source_no LIKE ? OR
          EXISTS (SELECT 1 FROM purchase_return_items pri JOIN items i ON pri.item_id = i.id
                  WHERE pri.purchase_return_id = pr.id AND (i.item_name LIKE ? OR i.item_code LIKE ?)))`
      );
      const term = `%${filters.search}%`;
      params.push(term, term, term, term);
    }

    if (filters.start_date) {
      conditions.push('pr.return_date >= ?');
      params.push(filters.start_date);
    }

    if (filters.end_date) {
      conditions.push('pr.return_date <= ?');
      params.push(filters.end_date);
    }

    if (filters.type) {
      conditions.push('pr.return_type = ?');
      params.push(filters.type);
    }

    if (filters.status) {
      conditions.push('pr.status = ?');
      params.push(filters.status);
    }

    if (filters.warehouse_id) {
      conditions.push('pr.warehouse_id = ?');
      params.push(filters.warehouse_id);
    }

    const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';

    const { column, order } = sanitizeSortParams(
      filters.sortBy || 'return_date',
      filters.sortOrder || 'DESC',
      PURCHASE_RETURN_HEADER_SORT_COLUMNS,
      'return_date',
      'DESC'
    );
    const sortColumn = RETURN_SORT_COLUMN_MAP[column] || 'pr.return_date';

    const offset = (pageNum - 1) * limitNum;
    const rows = db
      .prepare(`${HEADER_SELECT}${where} ORDER BY ${sortColumn} ${order}, pr.id DESC LIMIT ? OFFSET ?`)
      .all(...params, limitNum, offset) as PurchaseReturnHeaderRow[];

    const countRow = db
      .prepare(`SELECT COUNT(*) as total FROM purchase_returns pr
        JOIN warehouses w ON pr.warehouse_id = w.id${where}`)
      .get(...params) as { total: number };

    return { rows, total: countRow.total, pageNum, limitNum };
  }

  static getById(id: number, db: Database.Database): PurchaseReturnHeaderRow | undefined {
    const header = db
      .prepare(`${HEADER_SELECT} WHERE pr.id = ?`)
      .get(id) as PurchaseReturnHeaderRow | undefined;
    if (!header) return undefined;

    header.items = db.prepare(`
      SELECT
        pri.*,
        i.item_code,
        i.item_name,
        i.unit_of_measure
      FROM purchase_return_items pri
      JOIN items i ON pri.item_id = i.id
      WHERE pri.purchase_return_id = ?
      ORDER BY pri.id ASC
    `).all(id) as PurchaseReturnItemRow[];

    return header;
  }

  // ------------------------------------------------------------------
  // Create (transactional: stock + GL + credit note + ledger + audit)
  // ------------------------------------------------------------------

  /**
   * PRET-06 (task 4.5): returning goods worth more than is still owed
   * drives the supplier balance negative (a hidden receivable). Require
   * an explicit disposition and stamp it on the credit note's status.
   */
  private static assertDispositionAllowed(
    data: CreatePurchaseReturnDTO,
    totalAmount: number,
    db: Database.Database
  ): void {
    const unpaidBalance = PurchaseReturnModel.sourceUnpaidBalance(data.source_type, data.source_id, db);
    if (totalAmount > unpaidBalance + 0.01) {
      const d = data.disposition;
      if (d !== 'credit_on_account' && d !== 'refund_expected') {
        throw new Error(
          `Return value (${totalAmount.toFixed(2)}) exceeds the unpaid balance (${unpaidBalance.toFixed(2)}). ` +
          `Supply a disposition: 'credit_on_account' or 'refund_expected'.`
        );
      }
    } else if (data.disposition &&
      data.disposition !== 'credit_on_account' && data.disposition !== 'refund_expected') {
      throw new Error(`Invalid disposition '${data.disposition}' — use 'credit_on_account' or 'refund_expected'`);
    }

    if (data.disposition === 'refund_expected') {
      const collected = PurchaseReturnModel.sourceCollected(data.source_type, data.source_id, db);
      if (collected <= 0.01) {
        throw new Error(
          `Cannot refund ${totalAmount.toFixed(2)} — nothing has been collected against this ` +
          `${data.source_type === 'PURCHASE' ? 'purchase' : 'purchase order'}. ` +
          `Use 'credit_on_account' instead.`
        );
      }
    }
  }

  static create(data: CreatePurchaseReturnDTO, userId: number, db: Database.Database, headers?: PurchaseReturnHeaders): PurchaseReturnHeaderRow {
    if (!data.return_date) throw new Error('return_date is required');
    if (!data.source_type || !data.source_id) throw new Error('Source document is required');
    if (!data.warehouse_id) throw new Error('Restock warehouse is required');
    if (!data.items || data.items.length === 0) throw new Error('At least one item is required');

    const requestHash = hashRequestPayload(data);
    const transaction = db.transaction(() => {
      // ACCT-008: a retried return must not double-return stock or double-post
      // the credit note. The key is claimed in the same transaction, so a
      // rolled-back attempt leaves no claim and the retry proceeds.
      const start = startRequiredIdempotentRequest(db, headers, PURCHASE_RETURN_CREATE_SCOPE, requestHash);
      if (start.kind === 'error') throw new BusinessRuleError(start.status, start.message);
      if (start.kind === 'replay') return this.getById(start.resourceId, db) as PurchaseReturnHeaderRow;
      // Load the source document and validate every line against its
      // returnable quantity BEFORE mutating anything.
      const lines: PurchaseReturnLine[] = [];

      let totalQty = 0;
      let totalAmount = 0;

      const aggregated = aggregateReturnLines(data.items);


      // Validate each AGGREGATE against its source document headroom.
      for (const [sourceItemId, agg] of aggregated) {
        const line = data.source_type === 'PURCHASE'
          ? validatePurchaseSourceLine(db, data.source_id, sourceItemId, agg, data.return_date)
          : validatePurchaseOrderSourceLine(db, data.source_id, sourceItemId, agg, data.return_date);
        lines.push(line);
        totalQty += line.quantity;
        totalAmount += line.amount;
      }

      const netTotalAmount = roundCurrency(totalAmount);
      const totalInputTax = lines.reduce((sum, line) => addCurrency(sum, line.input_tax_amount), 0);
      totalAmount = addCurrency(netTotalAmount, totalInputTax);

      PurchaseReturnModel.assertDispositionAllowed(data, totalAmount, db);

      // Header
      const returnNo = this.generateReturnNo(db);
      const headerResult = db.prepare(`
        INSERT INTO purchase_returns (
          return_no, return_date, return_type, source_type, source_id,
          source_no, warehouse_id, reason, disposition, status, total_qty, total_amount,
          created_by, input_tax_amount
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'POSTED', ?, ?, ?, ?)
      `).run(
        returnNo,
        data.return_date,
        data.source_type === 'PURCHASE' ? 'PURCHASE_RETURN' : 'PO_RETURN',
        data.source_type,
        data.source_id,
        this.resolveSourceNo(data.source_type, data.source_id, db),
        data.warehouse_id,
        data.reason || null,
        data.disposition || null,
        totalQty,
        totalAmount,
        userId,
        totalInputTax
      );
      const returnId = headerResult.lastInsertRowid as number;
      if (start.key) claimIdempotencyKey(db, PURCHASE_RETURN_CREATE_SCOPE, start.key, requestHash, returnId);

      const insertLine = db.prepare(`
        INSERT INTO purchase_return_items (
          purchase_return_id, source_item_id, item_id, item_name,
          unit_cost, quantity, amount, input_tax_amount
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);

      // Stock: verify availability, then record negative movements per line.
      const batchLocationsEnabled = isFeatureEnabled(db, 'feature_batch_locations');

      const postPurchaseReturnLine = (line: PurchaseReturnLine): void => {
        // Stock must exist in the restock warehouse before we remove it.
        const balance = db.prepare(`
          SELECT quantity_physical FROM stock_balances
          WHERE item_id = ? AND warehouse_id = ?
        `).get(line.item_id, data.warehouse_id) as { quantity_physical: number } | undefined;
        const available = roundQty(balance ? Number(balance.quantity_physical) : 0);
        const requiredQty = roundQty(line.quantity);
        if (available < requiredQty) {
          throw new Error(
            `Insufficient stock for ${line.item_name} in warehouse ${data.warehouse_id}: ` +
            `available ${available}, required ${requiredQty}`
          );
        }

        // Deduct returned_quantity on the source document.
        if (data.source_type === 'PURCHASE') {
          db.prepare(`UPDATE purchases SET returned_quantity = COALESCE(returned_quantity, 0) + ? WHERE id = ?`)
            .run(line.quantity, line.source_item_id);
        } else {
          db.prepare(`UPDATE purchase_order_items SET returned_quantity = COALESCE(returned_quantity, 0) + ? WHERE id = ?`)
            .run(line.quantity, line.source_item_id);
        }

        // Negative stock movement — recordMovement handles stock_balances and
        // items.current_stock. It posts NO GL leg: postPurchaseReturnEntry
        // below already credits 1200 for this return, in this same
        // transaction, so an adjustment leg here would credit inventory twice.
        // See docs/known-issues.md item 4.
        const movement = StockMovementModel.recordMovement({
          item_id: line.item_id,
          warehouse_id: data.warehouse_id,
          movement_type: 'ADJUSTMENT',
          quantity: -line.quantity,
          unit_cost: line.unit_cost,
          skipAdjustmentFinancialPosting: true,
          reference_doctype: data.source_type === 'PURCHASE' ? 'PURCHASE_RETURN' : 'PO_RETURN',
          reference_docno: returnNo,
          remarks: `Return ${returnNo}${data.reason ? ': ' + data.reason : ''}`,
          movement_date: data.return_date,
        }, userId, db);

        // Track the movement on the movement row itself.
        db.prepare('UPDATE stock_movements SET purchase_return_id = ? WHERE id = ?')
          .run(returnId, movement.id);

        const batchDraws = drawFromSourceBatches(
          db, line, data.source_type, data.warehouse_id, batchLocationsEnabled
        );

        // D31: the movement above refreshed the mirror while the bins still
        // held the returned units. Re-run the refresh now that the bins are
        // drawn down, or the balance stays high by the returned quantity.
        StockMovementModel.syncStockBalancesExtension(line.item_id, data.warehouse_id, db);

        insertLine.run(
          returnId,
          line.source_item_id,
          line.item_id,
          line.item_name,
          line.unit_cost,
          line.quantity,
          line.amount,
          line.input_tax_amount
        );

        // Persist per-line batch consumption so void restores exactly
        // these batches (PRET-05, task 4.4).
        // New path: also record location_id (flag on only — legacy
        // databases don't have the column yet).
        for (const draw of batchDraws) {
          if (batchLocationsEnabled) {
            db.prepare(`
              INSERT INTO purchase_return_batches (return_line_id, batch_id, quantity, location_id)
              SELECT id, ?, ?, ? FROM purchase_return_items
              WHERE purchase_return_id = ? AND source_item_id = ?
              ORDER BY id DESC LIMIT 1
            `).run(draw.batchId, draw.quantity, draw.locationId, returnId, line.source_item_id);
          } else {
            db.prepare(`
              INSERT INTO purchase_return_batches (return_line_id, batch_id, quantity)
              SELECT id, ?, ? FROM purchase_return_items
              WHERE purchase_return_id = ? AND source_item_id = ?
              ORDER BY id DESC LIMIT 1
            `).run(draw.batchId, draw.quantity, returnId, line.source_item_id);
          }
        }
      };
      for (const line of lines) {
        postPurchaseReturnLine(line);
      }

      // GL reversal — Dr AP / Cr Inventory at actual return cost, keyed to
      // the return header so void can reverse it.
      if (totalAmount > 0) {
        AccountingService.postPurchaseReturnEntry(db, {
          purchaseId: returnId,
          purchaseNo: returnNo,
          returnAmount: netTotalAmount,
          inputTaxAmount: totalInputTax,
          returnDate: data.return_date,
          userId,
        });
      }

      // Supplier credit note + ledger entry.
      const creditNoteId = this.postCreditNote(
        db, returnId, returnNo, data, totalAmount, data.return_date, userId
      );

      db.prepare('UPDATE purchase_returns SET credit_note_id = ? WHERE id = ?').run(creditNoteId, returnId);

      // PRET-002: a refund_expected return means the supplier owes the
      // company money — open the claim that tracks expected → received.
      // The claim posts no GL; cash moves only when a receipt settles it.
      if ((data.disposition || 'credit_on_account') === 'refund_expected') {
        const note = db.prepare('SELECT supplier_id FROM credit_notes WHERE id = ?')
          .get(creditNoteId) as { supplier_id: number | null } | undefined;
        if (note?.supplier_id) {
          SupplierRefundClaimModel.create({
            supplier_id: note.supplier_id,
            claim_date: data.return_date,
            amount: totalAmount,
            reason: `Expected refund for return ${returnNo}`,
            return_id: returnId,
            credit_note_id: creditNoteId,
          }, userId, db);
        }
      }

      // Audit
      db.prepare(`
        INSERT INTO activity_log (user_id, action, entity_type, entity_id, description)
        VALUES (?, ?, ?, ?, ?)
      `).run(
        userId,
        'CREATE',
        'PurchaseReturn',
        returnId,
        `Created purchase return ${returnNo}: ${lines.length} line(s), ${totalQty} units, ${totalAmount.toFixed(2)} total`
      );

      return this.getById(returnId, db) as PurchaseReturnHeaderRow;
    });

    return transaction();
  }

  // ------------------------------------------------------------------
  // Void — full reversal (stock + GL + credit note + auto-refund + ledger + audit)
  // ------------------------------------------------------------------

  static voidReturn(id: number, userId: number, reason: string, db: Database.Database): PurchaseReturnHeaderRow {
    const header = this.getById(id, db);
    if (!header) throw new Error('Purchase return not found');
    if (header.status !== 'POSTED') throw new Error('Only POSTED returns can be voided');

    AccountingService.assertPeriodNotClosed(db, header.return_date, `Purchase return ${header.return_no}`);

    const transaction = db.transaction(() => {
      const lines = header.items || [];

      const reversePurchaseReturnLine = (line: typeof lines[number]): void => {
        // Restore returned_quantity on the source document.
        if (header.source_type === 'PURCHASE' && line.source_item_id) {
          db.prepare(`UPDATE purchases SET returned_quantity = MAX(0, COALESCE(returned_quantity, 0) - ?) WHERE id = ?`)
            .run(line.quantity, line.source_item_id);
        } else if (line.source_item_id) {
          db.prepare(`UPDATE purchase_order_items SET returned_quantity = MAX(0, COALESCE(returned_quantity, 0) - ?) WHERE id = ?`)
            .run(line.quantity, line.source_item_id);
        }

        // Positive reversal movement — puts stock back (balances +
        // current_stock handled by recordMovement). It posts NO GL leg, for
        // the same reason as the create side: voidJournalLinesByReference
        // below already reverses the PURCHASE_RETURN entry that credited
        // 1200. Suppressing both sides keeps the pair symmetric — suppressing
        // only create would leave the void debiting inventory twice.
        const reversal = StockMovementModel.recordMovement({
          item_id: line.item_id,
          warehouse_id: header.warehouse_id,
          movement_type: 'ADJUSTMENT',
          quantity: line.quantity,
          unit_cost: line.unit_cost,
          skipAdjustmentFinancialPosting: true,
          reference_doctype: header.return_type,
          reference_docno: header.return_no,
          skipBatchCreation: true,
          remarks: `Voided return ${header.return_no}${reason ? ': ' + reason : ''}`,
          movement_date: new Date().toISOString().split('T')[0],
        }, userId, db);

        // Track the reversal movement on the return header too.
        db.prepare('UPDATE stock_movements SET purchase_return_id = ? WHERE id = ?')
          .run(id, reversal.id);

        // PRET-05 (task 4.4): restore EXACTLY the batches the return
        // consumed (from purchase_return_batches) — not the newest layer.
        // Falls back to the newest-layer restore only for legacy returns
        // created before the consumption ledger existed.
        const consumed = db.prepare(`
          SELECT prb.batch_id, prb.quantity
          FROM purchase_return_batches prb
          WHERE prb.return_line_id = ?
        `).all(line.id) as Array<{ batch_id: number; quantity: number }>;

        if (consumed.length > 0) {
          const restoreConsumedReturnBatch = (c: typeof consumed[number]): void => {
            db.prepare(`UPDATE stock_batches SET quantity_remaining = MAX(0, quantity_remaining + ?) WHERE id = ?`)
              .run(c.quantity, c.batch_id);
            // BUG-014: restore to the recorded bin UNGATED, so the mirror moves
            // with the batch above. Gating it left the bin behind when the flag
            // was off. When no bin was recorded, fall back to the warehouse's
            // DEFAULT bin — the same get-or-create the other fixed paths use.
            const prb = db.prepare(`
              SELECT location_id FROM purchase_return_batches
              WHERE return_line_id = ? AND batch_id = ?
              LIMIT 1
            `).get(line.id, c.batch_id) as { location_id: number } | undefined;
            if (prb?.location_id) {
              const locRow = db.prepare(`
                SELECT id FROM locations WHERE warehouse_id = ? AND location_code = 'DEFAULT' LIMIT 1
              `).get(header.warehouse_id) as { id: number } | undefined;
              // Reuse the row's bin when it still exists; otherwise DEFAULT.
              const targetLocationId = (db.prepare('SELECT id FROM locations WHERE id = ?')
                .get(prb.location_id) as { id: number } | undefined)
                ? prb.location_id
                : locRow?.id;
              if (targetLocationId) {
                db.prepare(`
                  INSERT INTO batch_stock_by_location (batch_id, location_id, quantity_physical, quantity_reserved, quantity_available)
                  VALUES (?, ?, ?, 0, ?)
                  ON CONFLICT(batch_id, location_id) DO UPDATE SET
                    quantity_physical = quantity_physical + excluded.quantity_physical,
                    quantity_available = quantity_available + excluded.quantity_available
                `).run(c.batch_id, targetLocationId, c.quantity, c.quantity);
              }
            } else {
              StockMovementModel.mirrorBatchLocationDelta(c.batch_id, header.warehouse_id, c.quantity, db);
            }
          };
          for (const c of consumed) {
            restoreConsumedReturnBatch(c);
          }
        } else {
          const restoreLegacyReturnStock = (): void => {
            const latest = db.prepare(`
              SELECT id FROM stock_batches
              WHERE item_id = ? AND warehouse_id = ?
              ORDER BY received_date DESC, id DESC
              LIMIT 1
            `).get(line.item_id, header.warehouse_id) as { id: number } | undefined;
            if (latest) {
              db.prepare(`UPDATE stock_batches SET quantity_remaining = quantity_remaining + ? WHERE id = ?`)
                .run(line.quantity, latest.id);
              // BUG-014: the legacy path has no recorded bin, so create/credit
              // the warehouse DEFAULT bin ungated, matching the batch write.
              StockMovementModel.mirrorBatchLocationDelta(latest.id, header.warehouse_id, line.quantity, db);
            }
          };
          restoreLegacyReturnStock();
        }

        // D31: the reversal movement refreshed the mirror before the bins came
        // back. Refresh it again now that the bins hold the restored units.
        StockMovementModel.syncStockBalancesExtension(line.item_id, header.warehouse_id, db);
      };
      for (const line of lines) {
        reversePurchaseReturnLine(line);
      }

      // Reverse the GL entry (journal_lines voided by reference).
      AccountingService.voidJournalLinesByReference(db, 'PURCHASE_RETURN', id);

      // Reverse the supplier credit note + ledger entry.
      if (header.credit_note_id) {
        // PRET-002: the return's refund claim must be receipt-free before
        // the return can void — the receipts collected real cash that
        // only their own reversal can unwind.
        const claim = SupplierRefundClaimModel.getByReturnId(id, db);
        if (claim) {
          const liveReceipts = SupplierRefundClaimModel.liveReceiptCount(claim.id, db);
          if (liveReceipts > 0) {
            throw new BusinessRuleError(
              409,
              `Return ${header.return_no} cannot be voided — its refund claim ${claim.claim_no} has ` +
              `${liveReceipts} recorded receipt(s). Void the refund receipts first.`,
            );
          }
          SupplierRefundClaimModel.cancel(
            claim.id, userId,
            `Purchase return ${header.return_no} voided`,
            db,
          );
        }

        // PRET-001: legacy refunds recorded directly against this credit
        // note (before claims existed, no allocation) reverse with the
        // note so `Dr Cash / Cr AP` is not left posted for goods the
        // business no longer returned.
        const liveRefunds = db.prepare(`
          SELECT id FROM supplier_refunds
          WHERE credit_note_id = ? AND status = 'POSTED'
        `).all(header.credit_note_id) as Array<{ id: number }>;
        for (const refund of liveRefunds) {
          SupplierRefundModel.void(
            refund.id,
            userId,
            `Purchase return ${header.return_no} voided`,
            db
          );
        }

        const note = db.prepare(`SELECT * FROM credit_notes WHERE id = ?`)
          .get(header.credit_note_id) as { credit_no: string; amount: number; supplier_id: number | null; credit_date: string | null } | undefined;

        if (note) {
          // F-3 decision (Gull, Option A): the counter-entry carries the credit
          // note's own document date, never "today". The GL lines of this
          // return are voided at their own entry_date, so a today-dated ledger
          // row would split the supplier ledger from the GL for every day
          // between the return and the void. A legacy row without a credit_date
          // falls back to the return date, which the guard above already holds
          // open. Assert before any write so a closed period leaves no partial.
          const voidDate = note.credit_date || header.return_date;
          AccountingService.assertPeriodNotClosed(db, voidDate, `Credit note ${note.credit_no} void`);

          db.prepare(`
            UPDATE credit_notes SET status = 'VOIDED', voided_at = datetime('now'), voided_by = ? WHERE id = ?
          `).run(userId, header.credit_note_id);

          if (note.supplier_id) {
            // Debit restores the supplier balance (credit note had reduced it).
            SupplierLedgerModel.createEntry({
              supplier_id: note.supplier_id,
              transaction_date: voidDate,
              transaction_type: 'CREDIT_NOTE_VOID',
              reference_no: note.credit_no,
              debit: note.amount,
              credit: 0,
              description: `Void credit note ${note.credit_no} (return ${header.return_no})`,
            }, db);
            // PRET-04 (task 4.3): rebuild the running balance chain after
            // the voiding debit, same as every other createEntry site.
            SupplierLedgerModel.rebuildBalances(note.supplier_id, db);
          }
        }
      }

      db.prepare(`
        UPDATE purchase_returns
        SET status = 'VOIDED', voided_at = datetime('now'), voided_by = ?, voided_reason = ?
        WHERE id = ?
      `).run(userId, reason || null, id);

      db.prepare(`
        INSERT INTO activity_log (user_id, action, entity_type, entity_id, description)
        VALUES (?, ?, ?, ?, ?)
      `).run(
        userId,
        'VOID',
        'PurchaseReturn',
        id,
        `Voided purchase return ${header.return_no}${reason ? ': ' + reason : ''}`
      );

      return this.getById(id, db) as PurchaseReturnHeaderRow;
    });

    return transaction();
  }

  // ------------------------------------------------------------------
  // Helpers
  // ------------------------------------------------------------------

  private static resolveSourceNo(
    sourceType: string,
    sourceId: number,
    db: Database.Database
  ): string {
    if (sourceType === 'PURCHASE') {
      const row = db.prepare('SELECT purchase_no FROM purchases WHERE id = ?').get(sourceId) as
        { purchase_no: string } | undefined;
      if (!row) throw new Error('Purchase not found');
      return row.purchase_no;
    }
    const row = db.prepare('SELECT po_no FROM purchase_orders WHERE id = ?').get(sourceId) as
      { po_no: string } | undefined;
    if (!row) throw new Error('Purchase Order not found');
    return row.po_no;
  }

  /**
   * Create the supplier credit note + supplier ledger entry for a return.
   * PRET-03 (task 4.3): the supplier is resolved by FOREIGN KEY only
   * (purchases.supplier_id / purchase_orders.supplier_id). The old
   * name-based lookup silently picked an arbitrary match on duplicate
   * names and skipped the ledger entry on a miss — a credit note without
   * its supplier credit. Unresolvable → throw; the transaction rolls back.
   */
  private static postCreditNote(
    db: Database.Database,
    returnId: number,
    returnNo: string,
    data: CreatePurchaseReturnDTO,
    totalAmount: number,
    creditDate: string,
    userId: number
  ): number {
    let supplierId: number;

    if (data.source_type === 'PURCHASE_ORDER') {
      const po = db.prepare('SELECT supplier_id FROM purchase_orders WHERE id = ?')
        .get(data.source_id) as { supplier_id: number } | undefined;
      if (!po?.supplier_id) {
        throw new Error(
          `Purchase order ${data.source_id} has no resolvable supplier — cannot post the credit note`
        );
      }
      supplierId = po.supplier_id;
    } else {
      const purchase = db.prepare('SELECT supplier_id FROM purchases WHERE id = ?')
        .get(data.source_id) as { supplier_id: number | null } | undefined;
      if (!purchase?.supplier_id) {
        throw new Error(
          `Purchase ${data.source_id} has no linked supplier — cannot post the credit note`
        );
      }
      supplierId = purchase.supplier_id;
    }


    const creditNo = this.generateCreditNo(db);
    const result = db.prepare(`
      INSERT INTO credit_notes (
        credit_no, credit_date, supplier_id, source_type, source_id,
        amount, status, posted_by, disposition
      ) VALUES (?, ?, ?, 'PURCHASE_RETURN', ?, ?, 'POSTED', ?, ?)
    `).run(creditNo, creditDate, supplierId, returnId, totalAmount, userId, data.disposition || 'credit_on_account');
    const creditNoteId = result.lastInsertRowid as number;

    SupplierLedgerModel.createEntry({
      supplier_id: supplierId,
      transaction_date: creditDate,
      transaction_type: 'CREDIT_NOTE',
      reference_no: creditNo,
      debit: 0,
      credit: totalAmount,
      description: `Credit note ${creditNo} for return ${returnNo}`,
    }, db);
    // PRET-04 (task 4.3): keep suppliers.current_balance in lockstep —
    // createEntry alone never touches the header balance.
    SupplierLedgerModel.rebuildBalances(supplierId, db);

    return creditNoteId;
  }

  /**
   * Unpaid balance of the return's source document (PRET-06, task 4.5):
   * total minus what supplier payments have already settled, derived from
   * the authoritative allocation tables.
   */
  private static sourceCollected(
    sourceType: string,
    sourceId: number,
    db: Database.Database
  ): number {
    if (sourceType === 'PURCHASE') {
      const row = db.prepare(`
        SELECT COALESCE((SELECT SUM(amount) FROM purchase_allocations
          WHERE purchase_id = ? AND voided_at IS NULL), 0) AS paid
      `).get(sourceId) as { paid: number } | undefined;
      if (!row) throw new Error('Purchase not found');
      return Number(row.paid);
    }
    const row = db.prepare(`
      SELECT COALESCE((SELECT SUM(amount) FROM po_allocations
        WHERE po_id = ? AND voided_at IS NULL), 0) AS paid
    `).get(sourceId) as { paid: number } | undefined;
    if (!row) throw new Error('Purchase Order not found');
    return Number(row.paid);
  }

  private static sourceUnpaidBalance(
    sourceType: string,
    sourceId: number,
    db: Database.Database
  ): number {
    if (sourceType === 'PURCHASE') {
      const row = db.prepare(`
        SELECT total_payable - returned_amount AS total_cost, settled_amount AS paid
        FROM direct_purchase_payables WHERE id = ?
      `).get(sourceId) as { total_cost: number; paid: number } | undefined;
      if (!row) throw new Error('Purchase not found');
      return Number(row.total_cost) - Number(row.paid);
    }
    const row = db.prepare(`
      SELECT total_payable - returned_amount AS total_amount, settled_amount AS paid
      FROM purchase_order_payables WHERE id = ?
    `).get(sourceId) as { total_amount: number; paid: number } | undefined;
    if (!row) throw new Error('Purchase Order not found');
    return Number(row.total_amount) - Number(row.paid);
  }
}

export default PurchaseReturnModel;
