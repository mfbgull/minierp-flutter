import { localMonthCode } from '../utils/documentNumbering';
import { addCurrency, subtractCurrency, parseCurrency, decomposeLineAmount } from '../utils/currency';
import ledgerUtils from '../utils/ledgerUtils';
import { getNextSequenceNumber } from '../utils/sequence';
import { sanitizeSortParams, INVOICE_SORT_COLUMNS, INVOICE_RETURN_SORT_COLUMNS } from '../utils/sqlSanitizer';
import Database from 'better-sqlite3';
import logger from '../utils/logger';
import StockMovementModel from './StockMovement';
import type { ConsumptionEntry } from './StockMovement';
import { StockReservationModel } from './StockReservation';
import AccountingService from '../services/accountingService';
import InvoiceReturnModel from './InvoiceReturn';
import { isFeatureEnabled } from '../utils/featureFlags';
import { roundQty } from '../utils/quantity';
import { SqlParam } from '../utils/sqlTypes';
import { assertLegacyInvoiceAllocationsAllowed } from '../services/unappliedPaymentGuard';
import { assertNoPartyAdjustment } from '../utils/partyAdjustmentBalances';
import { appendAdjustmentSettlements } from '../utils/partyAdjustmentDetails';

/**
 * Reversal-rules guard rejection (rule 4/5: paid + returned documents
 * lock). Thrown by cancelInvoiceInternal for states the API caller can
 * correct (payments/returns present) — the controller maps it to HTTP
 * 409 rather than a 500 server fault.
 */
export type InvoiceReturnRow = {
  id: number;
  movement_no: string;
  item_id: number;
  warehouse_id: number;
  quantity: number;
  unit_cost: number;
  reference_doctype: string;
  invoice_no: string;
  remarks: string | null;
  return_date: string;
  created_at: string;
  created_by: number | null;
  item_code: string;
  item_name: string;
  unit_of_measure: string | null;
  warehouse_code: string;
  warehouse_name: string;
  created_by_username: string | null;
  customer_name: string | null;
  customer_id: number | null;
};

/** One bin an invoice line drew from, in the order the units left the bins. */
export type InvoiceLineBinDraw = {
  batch_id: number;
  location_id: number;
  quantity: number;
};

/**
 * A line of an invoice as the detail route returns it. `bin_consumption` is
 * where the line's units came from: the return form restocks those exact bins
 * and asks the user only for a line that has no draw (see
 * InvoiceReturnService.resolveReturnBins).
 */
export type InvoiceLineRow = {
  id: number;
  item_id: number;
  quantity: number;
  returned_qty: number;
  unit_price: number;
  amount: number;
  tax_rate: number | null;
  discount_type: string | null;
  discount_value: number | null;
  expiry_date: string | null;
  is_expired_at_sale: number | null;
  reservation_id: number | null;
  item_name: string | null;
  item_code: string | null;
  bin_consumption: InvoiceLineBinDraw[];
  /**
   * True when a return of this line must name the bin to restock into: the
   * line was sold from a batch, but no per-bin draw was recorded for it
   * (every sale made before the draw ledger existed). The return form asks
   * the user for those lines and sends `location_id`.
   */
  requires_return_bin: boolean;
};

export class InvoiceCancellationGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvoiceCancellationGuardError';
  }
}

interface Invoice {
  id: number;
  invoice_no: string;
  customer_id: number;
  customer_name?: string;
  so_id?: number; // Sales Order ID
  source_type?: 'SALES_ORDER' | 'DIRECT' | 'POS' | null;
  quotation_id?: number; // Direct link to quotation (if created via SO from quotation)
  invoice_date: string;
  due_date?: string;
  status: 'Draft' | 'Sent' | 'Unpaid' | 'Partially Paid' | 'Paid' | 'Overdue' | 'Cancelled' | 'Returned' | 'Partially Returned';
  payment_status: 'Unpaid' | 'Partially Paid' | 'Paid' | 'Overpaid' | 'Overdue';
  return_status: 'None' | 'Partially Returned' | 'Fully Returned';
  total_amount: number;
  paid_amount: number;
  adjusted_amount?: number;
  settled_amount?: number;
  balance_amount: number;
  credit_offset?: number;
  returned_amount: number;
  discount_scope?: string;
  discount_type?: string;
  discount_value?: number;
  notes?: string;
  terms?: string;
  expiry_notes?: string;
  override_sale?: number;
  created_by: number;
  created_by_username?: string;
  created_at: string;
  updated_at: string;
  items?: InvoiceItem[];
  so_no?: string; // Joined field when source_type is 'SALES_ORDER'
  quotation_no?: string; // Joined field when quotation_id exists
}

export interface InvoiceItem {
  id: number;
  invoice_id: number;
  item_id: number;
  item_code: string;
  item_name: string;
  quantity: number;
  unit_price: number;
  amount: number;
  tax_rate: number;
  discount_type: 'none' | 'percentage' | 'flat';
  discount_value: number;
  returned_qty: number;
  expiry_date?: string | null;
  is_expired_at_sale?: boolean;
  /** S-1: the active reservation this line fulfils, or null/absent when the
   * sale held none. The list route returns it so a grid-loaded edit can resend
   * each line's own reservation identity — the same field the detail route
   * (`getItems`) already exposes (NEW-4). */
  reservation_id?: number | null;
}

interface CreateInvoiceDTO {
  invoice_no?: string;
  customer_id: number;
  customer_name?: string;
  so_id?: number;
  source_type?: 'SALES_ORDER' | 'DIRECT' | 'MOBILE' | 'POS' | null;
  quotation_id?: number;
  invoice_date: string;
  due_date?: string;
  status?: 'Draft' | 'Sent' | 'Unpaid' | 'Partially Paid' | 'Paid' | 'Overdue' | 'Cancelled' | 'Returned' | 'Partially Returned';
  notes?: string;
  terms?: string;
  warehouse_id?: number;
  items: CreateInvoiceItemDTO[];
  discount_scope?: string;
  discount_type?: string;
  discount_value?: number;
  total_amount?: number;
  // Optional overrides for the monetary columns. When omitted, the model
  // defaults to paid_amount=0 / balance_amount=total_amount, which is
  // correct for invoices created without an initial payment. When a
  // payment is recorded as part of the same request, the caller MUST
  // pass these so the invoice's amounts reflect the recorded payment.
  paid_amount?: number;
  balance_amount?: number;
  credit_offset?: number;
}

export interface CreateInvoiceItemDTO {
  item_id: number;
  quantity: number;
  unit_price: number;
  tax_rate?: number;
  discount_type?: 'none' | 'percentage' | 'flat';
  discount_value?: number;
  /** Loose amount-driven lines: entered bill amount as the gross base. */
  amount?: number;
  /** S-1: the ACTIVE reservation this line fulfils (persisted for audit).
   * `null` is accepted as "no reservation" so a read invoice (whose items
   * expose `reservation_id: number | null`) can round-trip straight into an
   * edit payload. */
  reservation_id?: number | null;
}

export interface InvoiceFilters {
  status?: string;
  /** Multiple status values (`Paid,Partially Paid`) — the CSV `status`
   * param splits into this list and becomes an `IN` clause. */
  statuses?: string[];
  customer_id?: number;
  customer_name?: string;
  search?: string;
  start_date?: string;
  end_date?: string;
  source_type?: string;
  so_id?: number;
  limit?: number;
  sortBy?: string;
  sortOrder?: string;
  page?: number;
}

interface PaginatedInvoices {
  rows: Invoice[];
  total: number;
  pageNum: number;
  limitNum: number;
}

// Whitelisted sort columns → qualified SQL column for the list query (the
// customer/sales-order/quotation/user joins make bare names ambiguous).
const INVOICE_SORT_COLUMN_MAP: Record<string, string> = {
  invoice_no: 'i.invoice_no',
  invoice_date: 'i.invoice_date',
  customer_name: 'COALESCE(c.customer_name, i.customer_name)',
  status: 'i.status',
  payment_status: 'i.payment_status',
  return_status: 'i.return_status',
  total_amount: 'i.total_amount',
  paid_amount: 'i.paid_amount',
  balance_amount: 'i.balance_amount',
  due_date: 'i.due_date',
  created_at: 'i.created_at',
};

// Whitelisted sort columns → qualified SQL column for the returns query
// (the item/warehouse/user/invoice joins make bare names ambiguous).
const INVOICE_RETURN_SORT_COLUMN_MAP: Record<string, string> = {
  movement_no: 'sm.movement_no',
  return_date: 'sm.movement_date',
  item_name: 'i.item_name',
  customer_name: 'inv.customer_name',
  warehouse_name: 'w.warehouse_name',
  quantity: 'sm.quantity',
  unit_cost: 'sm.unit_cost',
  created_at: 'sm.created_at',
};

function assertInvoiceItemsValid(items: CreateInvoiceItemDTO[]): void {
  for (const item of items) {
    if (!item.item_id || item.item_id <= 0) throw new Error('Invalid item_id in invoice items');
    if (!item.quantity || item.quantity <= 0) throw new Error('Invalid quantity in invoice items');
    if (item.unit_price === undefined || item.unit_price < 0) throw new Error('Invalid unit_price in invoice items');
  }
}

function invoicePaymentStatus(data: CreateInvoiceDTO): string {
  return (data.status === 'Paid' || (data.paid_amount ?? 0) >= (data.total_amount ?? 0)) ? 'Paid'
    : data.status === 'Partially Paid' ? 'Partially Paid'
    : 'Unpaid';
}

/**
 * Positional parameters for the invoices INSERT, in column order.
 */
function buildInvoiceInsertParams(
  data: CreateInvoiceDTO,
  userId: number,
  totalAmount: number,
  paidAmount: number,
  balanceAmount: number,
  creditOffset: number
): SqlParam[] {
  const paymentStatus = invoicePaymentStatus(data);

  return [
    data.invoice_no || null,
    data.customer_id,
    data.customer_name || null,
    data.so_id || null,
    data.source_type || null,
    data.quotation_id || null,
    data.invoice_date,
    data.due_date || null,
    data.status || 'Unpaid',
    paymentStatus,
    'None',
    totalAmount,
    paidAmount,
    balanceAmount,
    data.notes || null,
    data.discount_scope || 'invoice',
    data.discount_type || 'percentage',
    data.discount_value || 0,
    data.terms || null,
    userId,
    creditOffset,
  ];
}

class InvoiceModel {
  /**
   * Consume a quantity of an item from the oldest available stock batches (FIFO).
   * Delegates to the centralized implementation in StockMovementModel.
   */
  static consumeFromOldestBatches(
    itemId: number,
    warehouseId: number,
    quantity: number,
    db: Database.Database,
    asOfDate?: string
  ): ConsumptionEntry[] {
    return StockMovementModel.consumeFromOldestBatches(itemId, warehouseId, quantity, db, asOfDate);
  }

  /**
   * After stock consumption, denormalize the earliest consumed-batch
   * expiry_date onto invoice items (near-expiry display support).
   *
   * Expired batches can no longer be consumed (sellable-stock rule),
   * so the is_expired_at_sale / expiry_notes writers are gone; existing
   * invoices keep rendering from stored data.
   *
   * @param invoiceId - The invoice to process
   * @param consumptions - Array of { itemId, consumption[] } per line item
   * @param db - Database connection
   */
  static denormalizeExpiryInfo(
    invoiceId: number,
    consumptions: Array<{ itemId: number; consumption: Array<{ batchId: number | null; consumed: number }> }>,
    db: Database.Database
  ): void {
    for (const { itemId, consumption } of consumptions) {
      // Get ALL invoice item rows for this item (handles duplicate lines)
      const invoiceItems = db.prepare(
        'SELECT id, item_id FROM invoice_items WHERE invoice_id = ? AND item_id = ?'
      ).all(invoiceId, itemId) as Array<{ id: number; item_id: number }>;

      if (invoiceItems.length === 0) continue;

      // Look up expiry dates from consumed batches
      const batchIds = consumption.filter(c => c.batchId !== null).map(c => c.batchId as number);
      if (batchIds.length === 0) continue;

      const batches = db.prepare(
        `SELECT id, expiry_date FROM stock_batches WHERE id IN (${batchIds.map(() => '?').join(',')})`
      ).all(...batchIds) as Array<{ id: number; expiry_date: string | null }>;

      // Find the earliest expiry date across consumed batches
      const dates = batches.map(b => b.expiry_date).filter((d): d is string => d !== null);
      if (dates.length === 0) continue;
      dates.sort();
      const earliestExpiry = dates[0];

      // Update ALL invoice item rows for this item with the expiry date
      for (const ii of invoiceItems) {
        db.prepare(
          'UPDATE invoice_items SET expiry_date = ? WHERE id = ?'
        ).run(earliestExpiry, ii.id);
      }
    }
  }

  /**
   * Get invoice by ID with items and source links
   */
  static getById(id: number, db: Database.Database): Invoice | undefined {
    const invoice = db.prepare(`
      SELECT
        i.*,
        ROUND(i.paid_amount + i.adjusted_amount, 2) AS settled_amount,
        CASE WHEN i.balance_amount <= 0 AND COALESCE(i.adjusted_amount,0) > 0 THEN 'Settled'
          WHEN i.balance_amount <= 0 AND COALESCE(i.paid_amount,0) > 0 THEN 'Paid' ELSE NULL END AS settlement_status,
        so.so_no,
        q.quotation_no,
        u.username as created_by_username
      FROM invoices i
      LEFT JOIN sales_orders so ON i.so_id = so.id
      LEFT JOIN quotations q ON i.quotation_id = q.id
      LEFT JOIN users u ON i.created_by = u.id
      WHERE i.id = ? AND i.deleted_at IS NULL
    `).get(id) as Invoice | undefined;

    if (!invoice) {
      return undefined;
    }

     // Get items
     const items = db.prepare(`
       SELECT
         ii.id, ii.invoice_id, ii.item_id, ii.quantity, ii.returned_qty, ii.unit_price, ii.amount,
         ii.tax_rate, ii.discount_type, ii.discount_value,
         ii.expiry_date, ii.is_expired_at_sale,
         i.item_code, i.item_name
       FROM invoice_items ii
       LEFT JOIN items i ON ii.item_id = i.id
       WHERE ii.invoice_id = ?
       ORDER BY ii.id
     `).all(id) as InvoiceItem[];

    return {
      ...invoice,
      items
    };
  }

  /**
   * Get all invoices with filters — paged. Returns the canonical
   * `{ rows, total, pageNum, limitNum }` shape (grid-pagination §1).
   */
  static getAll(filters: InvoiceFilters = {}, db: Database.Database): PaginatedInvoices {
    const pageNum = filters.page || 1;
    const limitNum = filters.limit || 10;

    const select = `
      SELECT
        i.*,
        ROUND(i.paid_amount + i.adjusted_amount, 2) AS settled_amount,
        CASE WHEN i.balance_amount <= 0 AND COALESCE(i.adjusted_amount,0) > 0 THEN 'Settled'
          WHEN i.balance_amount <= 0 AND COALESCE(i.paid_amount,0) > 0 THEN 'Paid' ELSE NULL END AS settlement_status,
        COALESCE(c.customer_name, i.customer_name) as customer_name,
        so.so_no,
        q.quotation_no,
        u.username as created_by_username
      FROM invoices i
      LEFT JOIN customers c ON i.customer_id = c.id
      LEFT JOIN sales_orders so ON i.so_id = so.id
      LEFT JOIN quotations q ON i.quotation_id = q.id
      LEFT JOIN users u ON i.created_by = u.id
      WHERE 1=1 AND i.deleted_at IS NULL
    `;
    const conditions: string[] = [];
    const params: SqlParam[] = [];

    if (filters.statuses && filters.statuses.length > 0) {
      conditions.push(`i.status IN (${filters.statuses.map(() => '?').join(',')})`);
      params.push(...filters.statuses);
    }

    if (filters.customer_id) {
      conditions.push('i.customer_id = ?');
      params.push(filters.customer_id);
    }

    if (filters.customer_name) {
      conditions.push('i.customer_name LIKE ?');
      params.push(`%${filters.customer_name}%`);
    }

    if (filters.search) {
      conditions.push(
        '(i.invoice_no LIKE ? OR COALESCE(c.customer_name, i.customer_name) LIKE ?)'
      );
      const term = `%${filters.search}%`;
      params.push(term, term);
    }

    if (filters.start_date) {
      conditions.push('i.invoice_date >= ?');
      params.push(filters.start_date);
    }

    if (filters.end_date) {
      conditions.push('i.invoice_date <= ?');
      params.push(filters.end_date);
    }

    if (filters.source_type) {
      conditions.push('i.source_type = ?');
      params.push(filters.source_type);
    }

    if (filters.so_id) {
      conditions.push('i.so_id = ?');
      params.push(filters.so_id);
    }

    const where = conditions.length ? ` AND ${conditions.join(' AND ')}` : '';

    // Sort — whitelisted via sqlSanitizer, mapped to qualified columns
    // (default matches the pre-paging behavior: newest invoice first).
    const { column, order } = sanitizeSortParams(
      filters.sortBy || 'invoice_date',
      filters.sortOrder || 'DESC',
      INVOICE_SORT_COLUMNS,
      'invoice_date',
      'DESC'
    );
    const sortColumn = INVOICE_SORT_COLUMN_MAP[column] || 'i.invoice_date';

    const offset = (pageNum - 1) * limitNum;
    const invoices = db
      .prepare(`${select}${where} ORDER BY ${sortColumn} ${order}, i.id DESC LIMIT ? OFFSET ?`)
      .all(...params, limitNum, offset) as Invoice[];

    const countRow = db
      .prepare(`SELECT COUNT(*) as total FROM invoices i
        LEFT JOIN customers c ON i.customer_id = c.id
        WHERE 1=1 AND i.deleted_at IS NULL${where}`)
      .get(...params) as { total: number };

    // Get items for each invoice
    const rows = invoices.map(invoice => {
      const items = db.prepare(`
        SELECT
          ii.id, ii.invoice_id, ii.item_id, ii.quantity, ii.returned_qty, ii.unit_price, ii.amount,
          ii.tax_rate, ii.discount_type, ii.discount_value,
          ii.expiry_date, ii.is_expired_at_sale,
          ii.reservation_id,
          i.item_code, i.item_name
        FROM invoice_items ii
        LEFT JOIN items i ON ii.item_id = i.id
        WHERE ii.invoice_id = ?
        ORDER BY ii.id
      `).all(invoice.id) as InvoiceItem[];

      return {
        ...invoice,
        items
      };
    });

    return { rows, total: countRow.total, pageNum, limitNum };
   }

   /**
   * Get sales cycle chain for an invoice (quotation -> SO -> invoice)
   */

  /**
   * Generate the next payment number atomically using a transaction.
   * This prevents race conditions where two concurrent requests could
   * read the same MAX(payment_no) and generate duplicates.
   */
  static generatePaymentNoAtomic(db: Database.Database): string {
    const settingKey = 'PAY_last_no';

    // Sync the PAY_last_no setting with the actual max payment_no by numeric
    // comparison (not string comparison). String MAX on PAY1000 vs PAY999
    // would return PAY999 because '9' > '1' at position 3, so we must
    // extract the numeric portion and use MAX on INTEGER.
    const maxResult = db.prepare(
      `SELECT MAX(CAST(SUBSTR(payment_no, 4) AS INTEGER)) as max_val FROM payments WHERE payment_no LIKE 'PAY%'`
    ).get() as { max_val: number | null } | undefined;

    const maxNo = maxResult?.max_val ?? 0;
    if (maxNo > 0) {
        // Atomically bump setting to at least maxNo so next number is fresh.
        // Type-affinity trap: SQLite's scalar MAX returns the TEXT operand
        // over an INTEGER one (TEXT > INTEGER in type ordering), so
        // MAX(2, '1') === '1' — a TEXT-bound param here would RESET the
        // sequence. CAST the bound param to INTEGER so both MAX sides share
        // a storage class. (Same fix as InvoiceReturnModel generators.)
        db.prepare(`
          INSERT INTO settings (key, value, updated_at)
          VALUES (?, CAST(? AS TEXT), CURRENT_TIMESTAMP)
          ON CONFLICT(key) DO UPDATE SET
            value = CAST(MAX(CAST(settings.value AS INTEGER), CAST(? AS INTEGER)) AS TEXT),
            updated_at = CURRENT_TIMESTAMP
        `).run(settingKey, maxNo.toString(), maxNo.toString());
    }

    // Atomically increment and get the next sequence number
    const nextNo = getNextSequenceNumber(db, settingKey);
    const now = new Date();
    const monthCode = localMonthCode(now);
    return `PAY-${monthCode}-${String(nextNo).padStart(5, '0')}`;
  }

  /**
   * Find the best warehouse for an item, with stock validation logging.
   * Returns the warehouse_id to use for deduction.
   */
  static findWarehouseForItem(db: Database.Database, itemId: number, requestedQty: number, explicitWarehouseId?: number): number {
    if (explicitWarehouseId) {
      // Validate stock at the explicit warehouse
      const balance = db.prepare(`
        SELECT warehouse_id, quantity_physical
        FROM stock_balances
        WHERE item_id = ? AND warehouse_id = ?
      `).get(itemId, explicitWarehouseId) as { warehouse_id: number; quantity_physical: number } | undefined;

      if (!balance || balance.quantity_physical < requestedQty) {
        logger.warn(
          `Insufficient stock for item ${itemId} at warehouse ${explicitWarehouseId}: ` +
          `available=${balance?.quantity_physical ?? 0}, requested=${requestedQty}. Proceeding anyway.`
        );
      }
      return explicitWarehouseId;
    }

    // Find warehouse with sufficient SELLABLE stock (non-expired,
    // non-halted, ACTIVE batches — same rules as the allocator).
    // stock_balances.quantity counts expired stock, so it must not
    // drive warehouse selection.
    const sellable = StockMovementModel.getSellableAvailability(itemId, null, db);
    const sufficient = sellable.find(w => w.sellable_qty >= requestedQty);
    if (sufficient) {
      return sufficient.warehouse_id;
    }

    if (sellable.length > 0) {
      const best = sellable.reduce((a, b) => (b.sellable_qty > a.sellable_qty ? b : a));
      logger.warn(
        `No warehouse has sufficient sellable stock for item ${itemId}: ` +
        `best sellable=${best.sellable_qty}, requested=${requestedQty}. ` +
        `Using warehouse ${best.warehouse_id}.`
      );
      return best.warehouse_id;
    }

    // No sellable stock anywhere — expired/blocked batches only (or none
    // at all). Fall back to default warehouse; the sale will fail inside
    // the transaction with a SellableStockUnavailableError.
    const defaultWarehouse = db.prepare(
      `SELECT id FROM warehouses WHERE warehouse_code = ? AND is_active = 1`
    ).get('WH-001') as { id: number } | undefined;

    logger.warn(
      `No sellable stock for item ${itemId} in any warehouse (all stock ` +
      `expired, halted, or location-blocked). Falling back to default warehouse.`
    );

    return defaultWarehouse ? defaultWarehouse.id : 1;
  }

  /**
   * Reverse stock movements for a list of invoice items that were previously sold.
   * Restores quantity_remaining on stock_batches and creates ADJUSTMENT movements
   * to fix stock_balances. Used during invoice update and delete.
   */
  /**
   * Credit `qty` of a batch back to ONE bin, and record it for audit. Used by
   * the reversal path, which may spread a single batch across several bins.
   */
  private static restoreBatchToBin(
    db: Database.Database,
    batchId: number,
    locationId: number,
    qty: number,
    invoiceNo: string,
    /** invoice_items.id this restock belongs to, or null when the caller does not know it. */
    invoiceItemId: number | null,
  ): void {
    if (qty <= 0) return;
    db.prepare(`
      INSERT INTO batch_stock_by_location (batch_id, location_id, quantity_physical, quantity_reserved, quantity_available)
      VALUES (?, ?, ?, 0, ?)
      ON CONFLICT(batch_id, location_id) DO UPDATE SET
        quantity_physical = quantity_physical + excluded.quantity_physical,
        quantity_available = quantity_available + excluded.quantity_available
    `).run(batchId, locationId, qty, qty);

    // Record the restoration for audit — identified by the invoice itself
    // (there is no separate return header table).
    const invRow = db.prepare(`
      SELECT id FROM invoices WHERE invoice_no = ? LIMIT 1
    `).get(invoiceNo) as { id: number } | undefined;
    if (invRow) {
      db.prepare(`
        INSERT INTO invoice_return_batches (invoice_id, invoice_item_id, batch_id, location_id, quantity, reference_doctype, reference_docno)
        VALUES (?, ?, ?, ?, ?, 'RETURN', ?)
      `).run(invRow.id, invoiceItemId, batchId, locationId, qty, invoiceNo);
    }
  }

  static reverseStockForItems(
    db: Database.Database,
    items: Array<{ id?: number; item_id: number; quantity: number; unit_price: number }>,
    invoiceNo: string,
    userId: number,
    referenceDoctype: string,
    explicitWarehouseId?: number,
    /** S-1 HIGH-1: per-line bin draws, keyed by invoice_items.id. */
    lineDraws?: Map<number, Array<{ batch_id: number; location_id: number; quantity: number }>>,
    /**
     * Per-line bin the USER chose, keyed by invoice_items.id. Used only when a
     * sale recorded no draw for that line, which the return path refuses to
     * guess (see InvoiceReturnService.resolveReturnBins). Without it the
     * reversal falls back to the warehouse DEFAULT, which is right for a
     * cancellation of an old sale but wrong for a return the user priced.
     */
    lineFallbackBins?: Map<number, number>
  ): Array<{ item_id: number; movement_id: number; quantity: number; warehouse_id: number; unit_cost: number }> {
    const posted: Array<{ item_id: number; movement_id: number; quantity: number; warehouse_id: number; unit_cost: number }> = [];
    const reverseInvoiceItemStock = (item: typeof items[number]): void => {
      // Find all SALE movements for this item + invoice (they have batch_id links)
      const saleMovements = db.prepare(`
        SELECT warehouse_id, quantity, unit_cost, batch_id
        FROM stock_movements
        WHERE item_id = ? AND reference_docno = ? AND movement_type = 'SALE'
        ORDER BY id
      `).all(item.item_id, invoiceNo) as Array<{
        warehouse_id: number;
        quantity: number;
        unit_cost: number;
        batch_id: number | null;
      }>;

      if (saleMovements.length === 0) {
        logger.warn(`[BatchReversal] No SALE movements found for item ${item.item_id} on invoice ${invoiceNo}`);
        return;
      }

      // A customer return is restocked into the warehouse the user chose
      // (return form); otherwise it goes back to the warehouse the sale
      // was dispatched from. Batch-quantity restore below stays on the
      // ORIGINAL sale batches either way — the chosen warehouse only
      // affects where the visible stock-summary movement lands.
      const warehouseId = explicitWarehouseId ?? saleMovements[0].warehouse_id;

      // Calculate how much was ALREADY returned for this item on this invoice
      const alreadyReturned = db.prepare(`
        SELECT COALESCE(SUM(quantity), 0) as total_returned
        FROM stock_movements
        WHERE item_id = ? AND reference_docno = ? AND movement_type = 'ADJUSTMENT' AND reference_doctype = 'RETURN'
      `).get(item.item_id, invoiceNo) as { total_returned: number };

      // NEW-G: a line with a live consumption ledger is restored from that
      // ledger, not from the invoice's SALE movements. An edit reuses the
      // invoice_no, so the movements still hold the ORIGINAL sale alongside
      // the edit's re-sale ([-2,-3] plus [-2,-2]); summing them shrank the
      // ratio and a following cancel restored 19.998 instead of 20. The
      // ledger already names the batches, bins and quantities this line still
      // has out, so it is rebuilt into one movement per batch — the same
      // granularity the sale wrote — and the proven walk below runs over it.
      // A line with no ledger (a legacy unbatched sale) keeps the movements.
      const lineLedger = item.id != null ? (lineDraws?.get(item.id) ?? []) : [];
      let restoreMovements = saleMovements;
      if (lineLedger.length > 0) {
        const perBatch = new Map<number, number>();
        for (const draw of lineLedger) {
          perBatch.set(draw.batch_id, roundQty((perBatch.get(draw.batch_id) ?? 0) + Number(draw.quantity)));
        }
        restoreMovements = [...perBatch].map(([batch_id, qty]) => ({
          warehouse_id: saleMovements[0].warehouse_id,
          quantity: -qty,
          unit_cost: 0,
          batch_id,
        }));
      }

      const totalSold = roundQty(restoreMovements.reduce((sum, m) => sum + Math.abs(m.quantity), 0));
      const totalToReturn = roundQty(Math.abs(item.quantity));
      const alreadyReturnedQty = roundQty(Math.abs(alreadyReturned.total_returned));
      const remainingToReturn = roundQty(Math.max(0, totalToReturn - alreadyReturnedQty));

      // For the return path, each call carries this return's quantity only,
      // so the effective remaining is the full totalToReturn. For cancel/delete
      // it is the original line qty minus any prior returns.
      const effectiveRemaining = referenceDoctype === 'RETURN' ? totalToReturn : remainingToReturn;
      if (effectiveRemaining <= 0) {
        logger.warn(`[BatchReversal] Item ${item.item_id} already fully returned on invoice ${invoiceNo}`);
        return;
      }

      // Ratio based on this return's quantity vs total sold.
      // For the return path, item.quantity is this return's quantity only,
      // so we use totalToReturn directly — already-returned quantity is
      // tracked per-call by the caller and must not be subtracted here,
      // otherwise subsequent partial returns under-restock physical stock
      // while the GL already posted the full return value.
      const effectiveQty = referenceDoctype === 'RETURN' ? totalToReturn : remainingToReturn;
      const ratio = Math.abs(totalSold) < 0.001 ? 1 : Math.min(effectiveQty / totalSold, 1);

      const restoreSaleBatchQuantities = (): void => {
        // Per item+batch position in the ledger, so successive movements of
        // the same batch restore to successive bins.
        const binCursors = new Map<string, number>();
        const binTaken = new Map<string, number>();
        // A SECOND partial return must continue where the first stopped. The
        // audit rows every restore writes name the bin that received units, so
        // they answer "how much of this draw is already back?" — without them
        // the walk restarts at the first bin and over-fills it. Only the return
        // path seeds: a cancel or an edit restores the whole remaining amount
        // against the same invoice, so its own earlier rows must not subtract.
        if (referenceDoctype === 'RETURN' && item.id != null && lineDraws) {
          // Scoped to the returning LINE. Invoice-wide summing looked right
          // until two lines of the same item were returned in turn: the
          // sibling line's restores then counted as this line's and pushed its
          // units past the bins they came from.
          const restoredRows = db.prepare(`
            SELECT batch_id, location_id, COALESCE(SUM(quantity), 0) AS qty
            FROM invoice_return_batches
            WHERE invoice_item_id = ?
            GROUP BY batch_id, location_id`).all(item.id) as Array<{
            batch_id: number; location_id: number; qty: number;
          }>;
          if (restoredRows.length > 0) {
            const restoredByBin = new Map<string, number>();
            for (const row of restoredRows) {
              restoredByBin.set(`${row.batch_id}:${row.location_id}`, roundQty(Number(row.qty)));
            }
            // The walk below names a draw by its batch AND its bin. Seeding by
            // position in the line's draw list instead would address the wrong
            // slot as soon as a line spans two batches, because a batch's draws
            // restart at 0 in the walk's own filtered view.
            (lineDraws.get(item.id) ?? []).forEach((draw) => {
              const seeded = restoredByBin.get(`${draw.batch_id}:${draw.location_id}`);
              if (seeded) binTaken.set(`${item.id}:${draw.batch_id}:${draw.location_id}`, seeded);
            });
          }
        }
        // Restore quantity on each consumed batch (new path: batch_stock_by_location)
        const restoreSaleBatch = (movement: typeof saleMovements[number]): void => {
          if (movement.batch_id !== null) {
            const restoreQty = roundQty(Math.abs(movement.quantity) * ratio);
            // BUG-014: the location restore is UNGATED, so it matches the
            // ungated `UPDATE stock_batches` below. Gating it left the mirror
            // behind whenever the flag was off, and a later flip showed the
            // sold units as still gone.
            const targetWarehouseId = explicitWarehouseId ?? movement.warehouse_id;
            // S-1 HIGH-1: a reservation-backed sale drained a NAMED bin. Put
            // the physical units back on that exact bin, not the warehouse
            // DEFAULT, or the stock reappears where it never was while the
            // reservation restore re-reserves the original (now-empty) bin.
            //
            // GLM review of fa84cf61: ONE BATCH CAN SPAN SEVERAL BINS, so the
            // restore must be split across that batch's ledger rows in the
            // order they were written. `find` returned only the first match
            // and reassembled the whole quantity there, over-filling that bin
            // and leaving the others short.
            const ledgerBins = item.id != null
              ? (lineDraws?.get(item.id) ?? []).filter((d) => d.batch_id === movement.batch_id)
              : [];
            if (ledgerBins.length > 0) {
              // A sale of one batch can produce SEVERAL movements (one per bin
              // drain). Walk a cursor per item+batch so the second movement
              // continues where the first stopped instead of restarting at the
              // first bin, which would over-fill it.
              const cursorKey = `${item.id}:${movement.batch_id}`;
              let cursor = binCursors.get(cursorKey) ?? 0;
              let left = restoreQty;
              while (left > 0 && cursor < ledgerBins.length) {
                const bin = ledgerBins[cursor];
                // How much of this ledger row has already been restored. The
                // seed above writes the same key.
                const takenKey = `${cursorKey}:${bin.location_id}`;
                const already = binTaken.get(takenKey) ?? 0;
                const availableInRow = roundQty(Number(bin.quantity) - already);
                if (availableInRow <= 0) { cursor += 1; continue; }
                const take = roundQty(Math.min(left, availableInRow));
                this.restoreBatchToBin(db, movement.batch_id, bin.location_id, take, invoiceNo, item.id ?? null);
                binTaken.set(takenKey, roundQty(already + take));
                left = roundQty(left - take);
                if (roundQty(Number(bin.quantity) - (binTaken.get(takenKey) ?? 0)) <= 0) cursor += 1;
              }
              binCursors.set(cursorKey, cursor);
              // Ledger covered less than the movement (e.g. a prior partial
              // return): the remainder belongs on the last named bin rather
              // than DEFAULT, because that bin is where the sale came from.
              if (left > 0) {
                const last = ledgerBins[ledgerBins.length - 1];
                this.restoreBatchToBin(db, movement.batch_id, last.location_id, left, invoiceNo, item.id ?? null);
              }
            } else {
              // No recorded draw. A user-chosen bin wins (a return of a line
              // whose sale predates draw recording), otherwise the warehouse
              // DEFAULT — correct for cancelling an old sale, never a guess
              // on the return path, which refuses such a line upstream.
              const chosenBin = item.id != null ? lineFallbackBins?.get(item.id) : undefined;
              if (chosenBin != null) {
                this.restoreBatchToBin(db, movement.batch_id, chosenBin, restoreQty, invoiceNo, item.id ?? null);
              } else {
                const locRow = db.prepare(`
                  SELECT id FROM locations WHERE warehouse_id = ? AND location_code = 'DEFAULT' LIMIT 1
                `).get(targetWarehouseId) as { id: number } | undefined;
                if (locRow) this.restoreBatchToBin(db, movement.batch_id, locRow.id, restoreQty, invoiceNo, item.id ?? null);
              }
            }

            // Credit the master batch row on every flag state. Consumption
            // decrements it at StockMovement.ts:953-956 ("for backward
            // compatibility"), but the flag-on restore path only credited the
            // location rows — so returned stock stayed invisible to
            // stock_batches.quantity_remaining, which is what Dashboard.ts:103
            // and :460 value inventory from, ungated by the flag. Keep this
            // write outside the isFeatureEnabled branch.
            db.prepare(`
              UPDATE stock_batches
              SET quantity_remaining = quantity_remaining + ?
              WHERE id = ?
            `).run(restoreQty, movement.batch_id);
          }
        };
        for (const movement of restoreMovements) {
          restoreSaleBatch(movement);
        }
      };
      restoreSaleBatchQuantities();

      // Calculate the total actual cost from the original SALE movements
      let totalActualCost = 0;
      let totalQty = 0;
      for (const movement of saleMovements) {
        const absQty = roundQty(Math.abs(movement.quantity));
        totalActualCost += roundQty(absQty * movement.unit_cost);
        totalQty += absQty;
      }
      const avgUnitCost = totalQty > 0 ? roundQty(totalActualCost / totalQty) : item.unit_price;

      // Add stock back (positive quantity to reverse the sale).
      // For returns, the caller supplies this return's quantity only,
      // so the full totalToReturn is recorded. For cancel/delete the
      // quantity is the original line qty and remainingToReturn == totalToReturn.
      const movementQty = referenceDoctype === 'RETURN' ? totalToReturn : remainingToReturn;
      const recordedMovement = StockMovementModel.recordMovement(
        {
          item_id: item.item_id,
          warehouse_id: warehouseId,
          movement_type: 'ADJUSTMENT',
          quantity: movementQty,
          // unit_cost stays on the movement for the audit trail and for
          // posted[].unit_cost consumers, but posts NO GL leg: postInvoice-
          // ReturnEntry and postCOGSReversalEntry already post the inventory
          // effect at true FIFO cost. A leg here is a third posting valued at
          // items.standard_cost — 17 existed on the dev database, 3 of them
          // misvalued (je=156, je=163, je=184 posted 500 against reversals of
          // 400/400/100). See server/docs/known-issues.md item 1.
          unit_cost: avgUnitCost,
          skipAdjustmentFinancialPosting: true,
          reference_doctype: referenceDoctype,
          reference_docno: invoiceNo,
          skipBatchCreation: true,
          remarks: `Stock reversed - Invoice ${invoiceNo} ${referenceDoctype === 'INVOICE_DELETE' ? 'deleted' : referenceDoctype === 'RETURN' ? 'returned' : 'updated'}`,
          movement_date: new Date().toISOString().split('T')[0],
        },
        userId,
        db
      );
      posted.push({
        item_id: item.item_id,
        movement_id: recordedMovement.id,
        quantity: movementQty,
        warehouse_id: warehouseId,
        unit_cost: avgUnitCost,
      });
    };
    for (const item of items) {
      reverseInvoiceItemStock(item);
    }
    return posted;
  }

  /**
   * BUG-010: re-consume the stock a deleted invoice returned, using the
   * EXACT batches and per-batch unit costs its original SALE movements
   * used — never today's oldest FIFO layers.
   *
   * The delete side (reverseStockForItems) credits each original
   * batch's quantity back (per-batch, ratio 1 for a full reversal), so
   * the same batches are guaranteed re-available here. Re-consuming
   * them at the original cost makes the stock ledger agree with the
   * un-voided COGS lines. A generic FIFO re-consume would instead
   * take whatever layer is oldest at restore time, so a sale in the
   * delete→restore window could pull differently-costed stock and the
   * GL and stock ledger would disagree (see docs/bugs.md BUG-010).
   *
   * Movements are recorded exactly like the original SALE rows so the
   * ADJUSTMENT 'RETURN' tracking and later reversals stay consistent.
   */
  static reconsumeRestoredInvoiceItems(
    db: Database.Database,
    invoiceId: number,
    invoiceNo: string,
    movementDate: string,
    userId: number
  ): void {
    const items = this.getInvoiceItemsForStockReverse(db, invoiceId);
    const findSaleMovements = db.prepare(`
      SELECT warehouse_id, quantity, unit_cost, batch_id
      FROM stock_movements
      WHERE item_id = ? AND reference_docno = ? AND movement_type = 'SALE'
      ORDER BY id
    `);

    const consumeBatch = (
      itemId: number,
      warehouseId: number,
      batchId: number,
      qty: number,
      locationId?: number,
    ): void => {
      if (isFeatureEnabled(db, 'feature_batch_locations')) {
        // HIGH-2: a reservation-backed sale came from a NAMED bin. Reading
        // DEFAULT alone made a rack sale look empty and refused the restore.
        let targetLocationId = locationId;
        if (targetLocationId == null) {
          const locRow = db.prepare(`
            SELECT id FROM locations WHERE warehouse_id = ? AND location_code = 'DEFAULT' LIMIT 1
          `).get(warehouseId) as { id: number } | undefined;
          targetLocationId = locRow?.id;
        }
        if (targetLocationId != null) {
          const avail = db.prepare(`
            SELECT quantity_available FROM batch_stock_by_location
            WHERE batch_id = ? AND location_id = ?
          `).get(batchId, targetLocationId) as { quantity_available: number } | undefined;
          if (!avail || roundQty(avail.quantity_available) < qty) {
            throw new Error(
              `restore invoice ${invoiceNo}: batch ${batchId} has insufficient location stock ` +
              `(need ${qty}, have ${avail?.quantity_available ?? 0}) — the returned stock was consumed after the delete`
            );
          }
        }
      }
      // BUG-014: the mirror draw-down is UNGATED, so it matches the ungated
      // `stock_batches` draw-down below. The guard above stays flag-gated
      // because it is a READ of the location source; the WRITE must happen
      // either way or the bin keeps stock its batch no longer has.
      StockMovementModel.mirrorBatchLocationDelta(batchId, warehouseId, -qty, db, locationId);
      const batchRow = db.prepare(`SELECT quantity_remaining FROM stock_batches WHERE id = ?`)
        .get(batchId) as { quantity_remaining: number } | undefined;
      if (!batchRow || roundQty(batchRow.quantity_remaining) < qty) {
        throw new Error(
          `restore invoice ${invoiceNo}: batch ${batchId} has insufficient stock ` +
          `(need ${qty}, have ${batchRow?.quantity_remaining ?? 0}) — the returned stock was consumed after the delete`
        );
      }
      db.prepare(`UPDATE stock_batches SET quantity_remaining = quantity_remaining - ? WHERE id = ?`)
        .run(qty, batchId);
    };

    for (const item of items) {
      type SaleRow = { warehouse_id: number; quantity: number; unit_cost: number; batch_id: number | null };
      const saleMovements = findSaleMovements.all(item.item_id, invoiceNo) as SaleRow[];
      if (saleMovements.length === 0) {
        throw new Error(
          `restore invoice ${invoiceNo}: no SALE movements for item ${item.item_id}; cannot re-consume its stock batch-faithfully`
        );
      }
      const warehouseId = saleMovements[0].warehouse_id;
      // Replay the bins this line actually sold from, in ledger order, so a
      // rack sale comes back to its own rack.
      const lineDraws = this.readLineBinDraws(db, [{ id: item.id }]);
      const itemDraws = lineDraws.get(item.id) ?? [];
      let drawCursor = 0;
      for (const sale of saleMovements) {
        const qty = roundQty(Math.abs(sale.quantity));
        if (qty <= 0) continue;
        let locationId: number | undefined;
        while (drawCursor < itemDraws.length && Number(itemDraws[drawCursor].quantity) <= 0) drawCursor += 1;
        const nextDraw = itemDraws[drawCursor];
        if (sale.batch_id !== null && nextDraw && nextDraw.batch_id === sale.batch_id) {
          locationId = nextDraw.location_id;
          drawCursor += 1;
        }
        if (sale.batch_id !== null) {
          consumeBatch(item.item_id, warehouseId, sale.batch_id, qty, locationId);
        }
        StockMovementModel.recordMovement(
          {
            item_id: item.item_id,
            warehouse_id: warehouseId,
            movement_type: 'SALE',
            quantity: -qty,
            unit_cost: sale.unit_cost,
            reference_doctype: 'INVOICE',
            reference_docno: invoiceNo,
            remarks: `Sold via Invoice ${invoiceNo} (restored)` +
              (sale.batch_id !== null ? ` (batch ${sale.batch_id})` : ' (legacy stock)'),
            movement_date: movementDate,
            batch_id: sale.batch_id ?? undefined,
            skipBatchCreation: true,
          },
          userId,
          db
        );
      }
    }
  }

  /**
   * Create a new invoice
   */
  static createInvoice(db: Database.Database, data: CreateInvoiceDTO, userId: number): number {
    if (!data.invoice_date) {
      throw new Error('invoice_date is required');
    }
    if (!data.items || data.items.length === 0) {
      throw new Error('At least one invoice item is required');
    }
    assertInvoiceItemsValid(data.items);

    // CRITICAL-1 fix: when the caller supplies paid_amount/balance_amount
    // overrides (e.g., an initial payment was recorded as part of the
    // same request), honor them. Otherwise default to 0 paid and the
    // full total as balance. This is critical for A/R correctness:
    // every invoice created with an initial payment was previously
    // saved with paid=0/balance=total, which left the monetary
    // columns inconsistent with the recorded payment_allocations.
    const totalAmount = data.total_amount ?? 0;
    const paidAmount = data.paid_amount ?? 0;
    const balanceAmount = data.balance_amount ?? Math.max(0, totalAmount - paidAmount);
    const creditOffset = data.credit_offset ?? 0;

    const result = db.prepare(`
      INSERT INTO invoices (
        invoice_no, customer_id, customer_name, so_id, source_type, quotation_id,
        invoice_date, due_date, status, payment_status, return_status,
        total_amount, paid_amount, balance_amount, notes,
        discount_scope, discount_type, discount_value, terms, created_by, credit_offset
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(...buildInvoiceInsertParams(
      data, userId, totalAmount, paidAmount, balanceAmount, creditOffset
    ));
    return result.lastInsertRowid as number;
  }

  /**
   * Create a new invoice item
   */
  static createInvoiceItem(db: Database.Database, invoiceId: number, item: CreateInvoiceItemDTO): number {
    // ACC-18 interim: the stored amount is always the server-computed
    // line total — round(base − discount) with tax applied at the line
    // boundary. The base is qty × price, or the entered `amount` for
    // loose amount-driven lines (the same base the validation summed).
    const { amount, netAmount, taxAmount } = decomposeLineAmount(item);
    const result = db.prepare(`
      INSERT INTO invoice_items (
        invoice_id, item_id, quantity, unit_price, amount,
        tax_rate, discount_type, discount_value,
        net_amount, tax_amount, reservation_id
      )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     `).run(      invoiceId,
      item.item_id,
      item.quantity,
      item.unit_price,
      amount,
      item.tax_rate || 0,
      item.discount_type || 'percentage',
      item.discount_value || 0,
      netAmount,
      taxAmount,
      item.reservation_id ?? null
    );
    return Number(result.lastInsertRowid);
  }

  /**
   * Σ stored invoice_items.tax_amount — the authoritative invoice tax.
   *
   * This is the single source of truth for GL Tax Payable postings: the
   * tax report and the return math both read these same stored columns,
   * so the GL must too (H3: tax posting matches stored invoice tax).
   * Returns 0 when the invoice has no rated lines (or no rows at all).
   */
  static getInvoiceTaxTotal(db: Database.Database, invoiceId: number): number {
    const row = db.prepare(`
      SELECT COALESCE(SUM(tax_amount), 0) AS tax
      FROM invoice_items WHERE invoice_id = ?
    `).get(invoiceId) as { tax: number };
    return parseCurrency(row.tax);
  }

  /**
   * Create a new payment
   */
  static createPayment(db: Database.Database, paymentNo: string, customerId: number, paymentDate: string, amount: number, paymentMethod?: string, referenceNo?: string, notes?: string): number {
    const result = db.prepare(`
      INSERT INTO payments (
        payment_no, customer_id, payment_date, amount,
        payment_method, reference_no, notes
      )
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      paymentNo,
      customerId,
      paymentDate,
      amount,
      paymentMethod || null,
      referenceNo || null,
      notes || null
    );
    return result.lastInsertRowid as number;
  }

  /**
   * Create a payment allocation
   */
  static createPaymentAllocation(db: Database.Database, paymentId: number, invoiceId: number, amount: number): void {
    db.prepare(`
      INSERT INTO payment_allocations (payment_id, invoice_id, amount)
      VALUES (?, ?, ?)
    `).run(paymentId, invoiceId, amount);
  }

  /**
   * Create a ledger entry
   * ACC-12: transactionDate is the caller's document date; the running
   * balance chains in (transaction_date, id) order over non-voided rows.
   */
  static createLedgerEntry(db: Database.Database, customerId: number, type: string, referenceNo: string, transactionDate: string, debit: number, credit: number, description: string): void {
    // Seed from the last row the rest of the ledger agrees on: `id` order,
    // excluding voided and reversal rows — the same filter and ordering
    // `ledgerUtils` and `rebuildLedgerBalances` use. Reading a reversal row's
    // stored balance seeds a chain from a value nothing maintains (audit
    // SALES-021).
    const lastBalanceResult = db.prepare(`
      SELECT balance FROM customer_ledger
      WHERE customer_id = ? AND voided = 0 AND reversed_by IS NULL
      ORDER BY id DESC
      LIMIT 1
    `).get(customerId) as { balance: number } | undefined;

    const lastBalance = parseCurrency(lastBalanceResult?.balance);
    const safeDebit = parseCurrency(debit);
    const safeCredit = parseCurrency(credit);
    const newBalance = subtractCurrency(addCurrency(lastBalance, safeDebit), safeCredit);

    db.prepare(`
      INSERT INTO customer_ledger (
        customer_id, transaction_date, transaction_type, reference_no,
        debit, credit, balance, description
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(customerId, transactionDate, type, referenceNo, safeDebit, safeCredit, newBalance, description);
  }

  /**
   * Get total paid for an invoice
   */

  /**
   * Get invoice by ID for balance calculation
   */

  /**
   * Update invoice record
   */
  static updateInvoice(db: Database.Database, invoiceId: number, data: Partial<CreateInvoiceDTO> & { 
    paid_amount: number; 
    balance_amount: number; 
    status: string; 
    payment_status?: string;
    return_status?: string;
    notes?: string; 
    discount_scope?: string; 
    discount_type?: string; 
    discount_value?: number; 
    terms?: string; 
  }): void {
    db.transaction(() => {
      assertNoPartyAdjustment(db, 'invoice', invoiceId);
      const existing = db.prepare<[number], { customer_id: number }>('SELECT customer_id FROM invoices WHERE id=?').get(invoiceId);
      if (existing && data.customer_id !== undefined && Number(data.customer_id) !== existing.customer_id) {
        assertLegacyInvoiceAllocationsAllowed(db, invoiceId);
      }
      db.prepare(`
        UPDATE invoices
        SET
          invoice_no = ?, customer_id = ?, invoice_date = ?, due_date = ?,
          status = ?, payment_status = ?, return_status = ?,
          total_amount = ?, paid_amount = ?, balance_amount = ?, notes = ?,
          discount_scope = ?, discount_type = ?, discount_value = ?, terms = ?,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(
        data.invoice_no,
        data.customer_id,
        data.invoice_date,
        data.due_date,
        data.status,
        data.payment_status || 'Unpaid',
        data.return_status || 'None',
        data.total_amount,
        data.paid_amount,
        data.balance_amount,
        data.notes || null,
        data.discount_scope || 'invoice',
        data.discount_type || 'percentage',
        data.discount_value || 0,
        data.terms || null,
        invoiceId
      );
    }).immediate();
  }

  /**
   * Get invoice items for stock reversal
   */
  /**
   * Record which bins an invoice line drained, so a reversal can restore
   * exactly those bins and a return can replay them. Every batched sale line
   * writes this now, not only a reservation-backed one: an unreserved FIFO
   * sale would otherwise leave no record of where its units came from, and a
   * partial return could only guess (see the Decision record on partial
   * returns of a line sold from two bins).
   *
   * An entry reports its own bins when the allocator kept them (`bins`), and
   * otherwise the single bin the reservation path named (`locationId`).
   * Entries with no bin at all are skipped: an unbatched legacy sale drew from
   * no bin, so it has no bin to restore.
   */
  static recordLineBinDraw(
    db: Database.Database,
    invoiceItemId: number,
    draw: Array<{ batchId: number | null; locationId?: number; consumed: number; bins?: Array<{ locationId: number; quantity: number }> }>,
  ): void {
    const ins = db.prepare(
      'INSERT INTO invoice_item_bin_consumption (invoice_item_id, batch_id, location_id, quantity) VALUES (?, ?, ?, ?)');
    for (const entry of draw) {
      if (entry.batchId == null) continue;
      if (entry.bins && entry.bins.length > 0) {
        for (const bin of entry.bins) ins.run(invoiceItemId, entry.batchId, bin.locationId, bin.quantity);
        continue;
      }
      if (entry.locationId == null) continue;
      ins.run(invoiceItemId, entry.batchId, entry.locationId, entry.consumed);
    }
  }

  /**
   * Reopen the reservations behind these invoice lines, restoring the exact
   * bins each line drained from the per-line ledger. Used by every operation
   * that reverses the sale (cancel, edit, delete): the rule is one place so no
   * path can drift. A line with no ledger row falls back to the reservation's
   * own stored allocations. Rows are deleted once applied, so a second
   * reversal of the same line cannot restore twice.
   *
   * Returns the draws it applied, keyed by invoice_items.id, so the stock
   * reversal can put physical units back on the SAME bins.
   */
  static readLineBinDraws(
    db: Database.Database,
    lines: Array<{ id: number }>,
  ): Map<number, Array<{ batch_id: number; location_id: number; quantity: number }>> {
    const draws = new Map<number, Array<{ batch_id: number; location_id: number; quantity: number }>>();
    const stmt = db.prepare(
      'SELECT batch_id, location_id, quantity FROM invoice_item_bin_consumption WHERE invoice_item_id = ? ORDER BY id');
    for (const line of lines) {
      // No reservation_id filter: this is a pure read of where the line's
      // units came from, and every reversal needs it (the return path has no
      // reservation). Callers that act on a reservation check that field
      // themselves - see reopenReservationsForLines.
      const draw = stmt.all(line.id) as Array<{ batch_id: number; location_id: number; quantity: number }>;
      if (draw.length > 0) draws.set(line.id, draw);
    }
    return draws;
  }

  /**
   * Reopen each line's reservation from the draws read above.
   * `keepLedger` is set by a soft delete, which stays reversible: the rows are
   * replayed by a restore instead of being dropped.
   */
  static reopenReservationsForLines(
    db: Database.Database,
    lines: Array<{ id: number; reservation_id?: number | null; quantity: number }>,
    draws: Map<number, Array<{ batch_id: number; location_id: number; quantity: number }>>,
    keepLedger = false,
  ): void {
    for (const line of lines) {
      if (!line.reservation_id) continue;
      const draw = draws.get(line.id);
      if (draw) {
        StockReservationModel.restoreConsumedBins(
          db, line.reservation_id, draw.map((d) => ({ batch_id: d.batch_id, location_id: d.location_id, quantity_reserved: roundQty(Number(d.quantity)) })));
        if (!keepLedger) db.prepare('DELETE FROM invoice_item_bin_consumption WHERE invoice_item_id = ?').run(line.id);
      } else {
        StockReservationModel.reopenForInvoiceLine(db, line.reservation_id, roundQty(Math.abs(line.quantity)));
      }
    }
  }

  /** S-1 restore: replay the kept ledger rows so the reservation is taken again. */
  static reconsumeRestoredLines(
    db: Database.Database,
    lines: Array<{ id: number; reservation_id?: number | null }>,
    draws: Map<number, Array<{ batch_id: number; location_id: number; quantity: number }>>,
  ): void {
    for (const line of lines) {
      if (!line.reservation_id) continue;
      const draw = draws.get(line.id);
      if (draw) StockReservationModel.reconsumedRestoredBins(db, line.reservation_id, draw);
    }
  }

  static getInvoiceItemsForStockReverse(db: Database.Database, invoiceId: number): Array<{ id: number; item_id: number; quantity: number; unit_price: number; reservation_id?: number | null }> {
    return db.prepare(`SELECT id, item_id, quantity, unit_price, reservation_id FROM invoice_items WHERE invoice_id = ? ORDER BY id`).all(invoiceId) as Array<{ id: number; item_id: number; quantity: number; unit_price: number; reservation_id?: number | null }>;
  }

  /**
   * Delete invoice items
   */
  static deleteInvoiceItems(db: Database.Database, invoiceId: number): void {
    db.prepare(`DELETE FROM invoice_items WHERE invoice_id = ?`).run(invoiceId);
  }

  /**
   * Reverse customer ledger entries matching a document reference.
   * ACC-20: scoped to the owning customer so a colliding reference_no
   * cannot touch another party's rows.
   */
  static deleteLedgerEntryByReference(db: Database.Database, referenceNo: string, customerId: number): void {
    // ACC-14: ledgers are append-only. Reverse matching rows instead of
    // deleting them so the audit trail survives. Scoped to INVOICE-type
    // rows (invoice_no is UNIQUE, but the reference column also carries
    // CANCELLATION/PAYMENT references for other customers).
    const rows = db.prepare(
      `SELECT id FROM customer_ledger WHERE reference_no = ? AND voided = 0 AND transaction_type = 'INVOICE' AND customer_id = ?`
    ).all(referenceNo, customerId) as Array<{ id: number }>;
    for (const row of rows) {
      ledgerUtils.reverseLedgerEntry('customer_ledger', row.id, `document ${referenceNo} updated/deleted`);
    }
  }

  /**
   * Void this invoice's OWN sales-return GL groups (reversal-rules
   * rules 2 + 3). One primitive for every invoice reversal path
   * (cancel + soft-delete) so the two can never diverge.
   *
   * Return postings are keyed to the RETURN DOCUMENT —
   * journal_lines.reference_id = invoice_returns.id (see
   * postInvoiceReturnEntry / postCOGSReversalEntry) — and
   * invoice_returns.id is an AUTOINCREMENT sequence that is independent
   * of invoices.id. Voiding INVOICE_RETURN by the bare invoice id
   * therefore reverses the AR / Sales Returns / Tax Payable / COGS of a
   * return whose numeric id merely coincides with this invoice id but
   * which belongs to a DIFFERENT invoice. Two passes, both scoped:
   *   1. this invoice's returns, by their real return id;
   *   2. legacy invoice-keyed rows, excluding any group a different
   *      invoice's return has already claimed.
   *
   * Returns the number of lines voided (0 is legitimate). Safe to call
   * when the invoice has no returns.
   */
  static voidOwnReturnJournalLines(
    db: Database.Database,
    invoiceId: number,
    userId: number,
    voidReason: string,
  ): number {
    let voided = 0;
    for (const ret of InvoiceReturnModel.getByInvoiceId(db, invoiceId)) {
      voided += AccountingService.voidJournalLinesByReference(
        db, 'INVOICE_RETURN', ret.id,
        { voidedBy: userId, voidReason },
      );
    }
    return voided + AccountingService.voidOwnInvoiceReturnLines(
      db, invoiceId,
      { voidedBy: userId, voidReason },
    );
  }

  /**
   * Shared invoice-cancellation primitive (reversal-rules rule 2).
   *
   * Called by BOTH cancelInvoice (POST /api/invoices/:id/cancel) and
   * SalesOrder.cancel (POST /api/sales/:id/cancel) so the two paths can
   * never diverge again. Performs the full reversal inside the caller's
   * transaction:
   *
   *   1. guards: not already Cancelled, no payments, no returns
   *   2. stock reversal (exact-batch restore + ADJUSTMENT movements,
   *      reference_doctype INVOICE_CANCEL)
   *   3. GL void by reference: INVOICE + INVOICE_RETURN journal_lines
   *      (COGS lines share reference_type INVOICE)
   *   4. customer ledger: append-only CANCELLATION credit
   *   5. rebuild ledger + customer balance (throw on failure)
   *
   * The caller MUST wrap this in db.transaction — every step must
   * commit or roll back together (all-or-nothing rule).
   */
  static cancelInvoiceInternal(
    db: Database.Database,
    invoice: Invoice,
    userId: number
  ): void {
    assertLegacyInvoiceAllocationsAllowed(db, invoice.id);
    assertNoPartyAdjustment(db, 'invoice', invoice.id);

    // Model-layer period guard (CODE-001): the controller check is not a
    // guard — any internal caller reaches this path. Assert on the document
    // date before any write.
    AccountingService.assertPeriodNotClosed(
      db,
      invoice.invoice_date,
      `Invoice ${invoice.invoice_no} cancellation`
    );

    // ---- Guards (rule 4/5: paid + returned documents lock) ----
    if (invoice.status === 'Cancelled') {
      throw new Error('Invoice is already cancelled');
    }
    const paid = parseCurrency(invoice.paid_amount);
    if (paid > 0) {
      throw new InvoiceCancellationGuardError(
        `Cannot cancel invoice ${invoice.invoice_no} with recorded payments (${paid.toFixed(2)}). Reverse or delete the payments first.`
      );
    }
    const returned = parseCurrency(invoice.returned_amount);
    if (returned > 0) {
      throw new InvoiceCancellationGuardError(
        `Cannot cancel invoice ${invoice.invoice_no} with returned items (${returned.toFixed(2)}). Void the returns first.`
      );
    }

    // ---- 1. Stock reversal ----
    const items = InvoiceModel.getInvoiceItemsForStockReverse(db, invoice.id);
    // HIGH-1: the physical reversal must land on the bin the sale drained,
    // not on the warehouse's DEFAULT bin. The per-line ledger is the only
    // record of that bin, so read it before the reservation restore deletes it.
    const lineDraws = InvoiceModel.readLineBinDraws(db, items);
    if (items.length > 0) {
      InvoiceModel.reverseStockForItems(db, items, invoice.invoice_no, userId, 'INVOICE_CANCEL', undefined, lineDraws);
    }

    // Decision A: a void reopens each line's consumed reservation, but only
    // when the reservation's source order is still active. The stock reversal
    // above restored the physical quantity; this restores the reserve. Runs
    // inside the caller's transaction so both commit together.
    InvoiceModel.reopenReservationsForLines(db, items, lineDraws);

    // ---- 2. GL void (canonical journal_lines) ----
    const voidReason = `Invoice ${invoice.invoice_no} cancelled`;
    const voidedInvoice = AccountingService.voidJournalLinesByReference(
      db, 'INVOICE', invoice.id,
      { voidedBy: userId, voidReason }
    );
    // Return GL groups are keyed to the RETURN document, not the
    // invoice, so they must be voided by return id — see
    // InvoiceModel.voidOwnReturnJournalLines.
    const voidedReturn = InvoiceModel.voidOwnReturnJournalLines(db, invoice.id, userId, voidReason);
    if ((voidedInvoice ?? 0) + (voidedReturn ?? 0) === 0 && parseCurrency(invoice.total_amount) > 0) {
      throw new Error(
        `Refusing to cancel invoice ${invoice.invoice_no}: no journal lines were voided — GL state unexpected`
      );
    }

    // ---- 3. Customer ledger: append-only CANCELLATION credit ----
    // ACC-12: date the reversal at the invoice's own date so the chain
    // treats the pair as net-zero at the original position.
    InvoiceModel.createLedgerEntry(
      db,
      invoice.customer_id,
      'CANCELLATION',
      invoice.invoice_no,
      invoice.invoice_date.slice(0, 10),
      0,
      invoice.total_amount,
      `Invoice ${invoice.invoice_no} cancelled`
    );

    // ---- 4. Rebuilds throw on failure (rule 9) ----
    ledgerUtils.rebuildLedgerBalances(invoice.customer_id);
    ledgerUtils.recalcCustomerBalanceFromLedger(invoice.customer_id);

    // ---- 5. Status stamp ----
    db.prepare(`
      UPDATE invoices SET status = 'Cancelled', payment_status = 'Unpaid', return_status = 'None', updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(invoice.id);
  }

  /**
   * Delete invoice
   */

  /**
   * Get invoices by quotation ID (via SO or direct)
   */
  static getByQuotationId(quotationId: number, db: Database.Database): Invoice[] {
    const query = `
      SELECT
        i.*,
        ROUND(i.paid_amount + i.adjusted_amount, 2) AS settled_amount,
        CASE WHEN i.balance_amount <= 0 AND COALESCE(i.adjusted_amount,0) > 0 THEN 'Settled'
          WHEN i.balance_amount <= 0 AND COALESCE(i.paid_amount,0) > 0 THEN 'Paid' ELSE NULL END AS settlement_status,
        so.so_no,
        q.quotation_no,
        u.username as created_by_username
      FROM invoices i
      LEFT JOIN sales_orders so ON i.so_id = so.id AND so.source_id = ?
      LEFT JOIN quotations q ON i.quotation_id = q.id OR (so.source_id = q.id)
      LEFT JOIN users u ON i.created_by = u.id
      WHERE i.quotation_id = ? OR i.so_id IN (SELECT id FROM sales_orders WHERE source_id = ?)
      ORDER BY i.invoice_date DESC
    `;

    const invoices = db.prepare(query).all(quotationId, quotationId, quotationId) as Invoice[];

    // Get items for each invoice
    return invoices.map(invoice => {
      const items = db.prepare(`
        SELECT
          ii.id, ii.invoice_id, ii.item_id, ii.quantity, ii.returned_qty, ii.unit_price, ii.amount,
          ii.tax_rate, ii.discount_type, ii.discount_value,
          ii.expiry_date, ii.is_expired_at_sale,
          i.item_code, i.item_name
        FROM invoice_items ii
        LEFT JOIN items i ON ii.item_id = i.id
        WHERE ii.invoice_id = ?
        ORDER BY ii.id
      `).all(invoice.id) as InvoiceItem[];

      return {
        ...invoice,
        items
      };
    });
  }

  /**
   * Update invoice source tracking (used when converting SO to invoice)
   */

  /**
   * Get invoice statistics by customer
   */

  /**
   * Get invoices by status filter — delegates to the paged query so the
   * status-CSV path and the paged list share one definition. Kept for
   * backward compatibility (returns the full unfiltered-by-page set).
   */

  static getWithCustomer(id: number, db: Database.Database) {
    return db.prepare(`
      SELECT i.*, ROUND(i.paid_amount + i.adjusted_amount, 2) AS settled_amount,
             CASE WHEN i.balance_amount <= 0 AND COALESCE(i.adjusted_amount,0) > 0 THEN 'Settled'
               WHEN i.balance_amount <= 0 AND COALESCE(i.paid_amount,0) > 0 THEN 'Paid' ELSE NULL END AS settlement_status,
             c.customer_name, c.email as customer_email,
             c.phone as customer_phone, c.billing_address as customer_address
      FROM invoices i LEFT JOIN customers c ON i.customer_id = c.id WHERE i.id = ?
    `).get(id);
  }  /**
   * Invoice lines of one invoice, each carrying the bins it drew from as
   * `bin_consumption` (oldest draw first). The return form needs them: a line
   * WITH draws is restocked to those exact bins and the user is not asked,
   * while a line WITHOUT them has no recorded answer and the user must choose
   * (see InvoiceReturnService.resolveReturnBins).
   *
   * Only the ids and the quantity travel — the client labels the bin from the
   * warehouse's location list, which the return form loads anyway.
   */
  static getItems(invoiceId: number, db: Database.Database): InvoiceLineRow[] {
    const lines = db.prepare(
      `SELECT ii.id, ii.item_id, ii.quantity, ii.returned_qty, ii.unit_price, ii.amount, ii.tax_rate,
             ii.discount_type, ii.discount_value, ii.expiry_date, ii.is_expired_at_sale,
             ii.reservation_id,
             item.item_name, item.item_code,
             (SELECT COUNT(*) FROM invoice_item_bin_consumption bc WHERE bc.invoice_item_id = ii.id)
               AS draw_count,
             (SELECT COUNT(*) FROM stock_movements sm
               JOIN invoices inv ON inv.id = ii.invoice_id
              WHERE sm.item_id = ii.item_id AND sm.reference_docno = inv.invoice_no
                AND sm.movement_type = 'SALE' AND sm.batch_id IS NOT NULL)
               AS batched_sale_count
      FROM invoice_items ii LEFT JOIN items item ON ii.item_id = item.id
      WHERE ii.invoice_id = ?
      ORDER BY ii.id`
    ).all(invoiceId) as Array<
      Omit<InvoiceLineRow, 'bin_consumption' | 'requires_return_bin'>
      & { draw_count: number; batched_sale_count: number }
    >;

    const drawRows = db.prepare(
      `SELECT bc.invoice_item_id, bc.batch_id, bc.location_id, bc.quantity
       FROM invoice_item_bin_consumption bc
       JOIN invoice_items ii ON ii.id = bc.invoice_item_id
       WHERE ii.invoice_id = ?
       ORDER BY bc.id`).all(invoiceId) as Array<{
      invoice_item_id: number; batch_id: number; location_id: number; quantity: number;
    }>;

    const byLine = new Map<number, typeof drawRows>();
    for (const row of drawRows) {
      const bucket = byLine.get(row.invoice_item_id) ?? [];
      bucket.push(row);
      byLine.set(row.invoice_item_id, bucket);
    }

    // The server refuses a no-draw return in BOTH flag states, so the client
    // must be told to ask in both. Gating this on the flag sent a flag-off user
    // a 400 it had no way to answer.
    return lines.map(({ draw_count, batched_sale_count, ...line }) => ({
      ...line,
      bin_consumption: (byLine.get(line.id) ?? []).map((row) => ({
        batch_id: row.batch_id,
        location_id: row.location_id,
        quantity: row.quantity,
      })),
      requires_return_bin: batched_sale_count > 0 && draw_count === 0,
    }));
  }

  static getPayments(invoiceId: number, db: Database.Database) {
    const rows = db.prepare(`
      SELECT p.id, p.payment_no, p.payment_date, p.payment_method,
             p.reference_no, p.notes, pa.amount
      FROM payment_allocations pa JOIN payments p ON pa.payment_id = p.id
      WHERE pa.invoice_id = ? AND pa.voided_at IS NULL ORDER BY p.payment_date DESC
    `).all(invoiceId) as Array<{ id: number; payment_no: string; payment_date: string; payment_method: string; reference_no: string; notes: string; amount: number }>;

    const invoice = db.prepare('SELECT credit_offset, invoice_no FROM invoices WHERE id = ?').get(invoiceId) as { credit_offset: number; invoice_no: string } | undefined;

    if (invoice && invoice.credit_offset > 0) {
      rows.push({
        id: 0,
        payment_no: `CREDIT-${invoice.invoice_no}`,
        payment_date: '',
        payment_method: 'CREDIT',
        reference_no: `Credit offset for ${invoice.invoice_no}`,
        notes: 'Customer credit applied',
        amount: invoice.credit_offset,
      });
    }

    appendAdjustmentSettlements(db, rows, { kind: 'invoice', id: invoiceId });

    return rows;
  }

  static getItemsForStockReverse(invoiceId: number, db: Database.Database) {
    return db.prepare(`SELECT item_id, quantity, unit_price FROM invoice_items WHERE invoice_id = ?`).all(invoiceId) as Array<{ item_id: number; quantity: number; unit_price: number }>;
  }

  static getBySalesOrderId(soId: number, db: Database.Database): Invoice[] {
    return db.prepare(`
      SELECT i.*, ROUND(i.paid_amount + i.adjusted_amount, 2) AS settled_amount,
             CASE WHEN i.balance_amount <= 0 AND COALESCE(i.adjusted_amount,0) > 0 THEN 'Settled'
               WHEN i.balance_amount <= 0 AND COALESCE(i.paid_amount,0) > 0 THEN 'Paid' ELSE NULL END AS settlement_status,
             c.customer_name
      FROM invoices i
      LEFT JOIN customers c ON i.customer_id = c.id
      WHERE i.so_id = ?
    `).all(soId) as Invoice[];
  }

  static getStatsByDateRange(startDate: string, endDate: string, db: Database.Database) {
    return db.prepare(`
      SELECT COUNT(*) as total_invoices, COALESCE(SUM(total_amount), 0) as total_revenue,
        COUNT(DISTINCT customer_id) as unique_customers
      FROM invoices
      WHERE invoice_date BETWEEN ? AND ?
    `).all(startDate, endDate);
  }

  /**
   * Return a list of all invoice-return stock movements for the returns
   * history page — paged. Filters by reference_doctype = 'RETURN' (from
   * invoice return processing). Returns the canonical `{ rows, total,
   * pageNum, limitNum }` shape.
   */
  static getReturnHistory(
    filters: {
      start_date?: string;
      end_date?: string;
      item_id?: number;
      search?: string;
      warehouse_name?: string;
      sortBy?: string;
      sortOrder?: string;
      page?: number;
      limit?: number;
    } = {},
    db: Database.Database
  ): { rows: InvoiceReturnRow[]; total: number; pageNum: number; limitNum: number } {
    const pageNum = filters.page || 1;
    const limitNum = filters.limit || 10;

    const select = `
      SELECT
        sm.id,
        sm.movement_no,
        sm.item_id,
        sm.warehouse_id,
        sm.quantity,
        sm.unit_cost,
        sm.reference_doctype,
        sm.reference_docno as invoice_no,
        sm.remarks,
        sm.movement_date as return_date,
        sm.created_at,
        sm.created_by,
        i.item_code,
        i.item_name,
        i.unit_of_measure,
        w.warehouse_code,
        w.warehouse_name,
        u.username as created_by_username,
        inv.customer_name,
        inv.customer_id
      FROM stock_movements sm
      JOIN items i ON sm.item_id = i.id
      JOIN warehouses w ON sm.warehouse_id = w.id
      LEFT JOIN users u ON sm.created_by = u.id
      LEFT JOIN invoices inv ON sm.reference_docno = inv.invoice_no
      WHERE sm.reference_doctype = 'RETURN'
        AND sm.quantity > 0
    `;
    const conditions: string[] = [];
    const params: SqlParam[] = [];

    if (filters.start_date) {
      conditions.push('sm.movement_date >= ?');
      params.push(filters.start_date);
    }

    if (filters.end_date) {
      conditions.push('sm.movement_date <= ?');
      params.push(filters.end_date);
    }

    if (filters.item_id) {
      conditions.push('sm.item_id = ?');
      params.push(filters.item_id);
    }

    if (filters.warehouse_name) {
      conditions.push('w.warehouse_name = ?');
      params.push(filters.warehouse_name);
    }

    if (filters.search) {
      conditions.push(
        '(sm.movement_no LIKE ? OR i.item_name LIKE ? OR inv.customer_name LIKE ? OR sm.reference_docno LIKE ?)'
      );
      const term = `%${filters.search}%`;
      params.push(term, term, term, term);
    }

    const where = conditions.length ? ` AND ${conditions.join(' AND ')}` : '';

    // Sort — whitelisted via sqlSanitizer, mapped to qualified columns
    // (default matches the pre-paging behavior: newest return first).
    const { column, order } = sanitizeSortParams(
      filters.sortBy || 'return_date',
      filters.sortOrder || 'DESC',
      INVOICE_RETURN_SORT_COLUMNS,
      'return_date',
      'DESC'
    );
    const sortColumn = INVOICE_RETURN_SORT_COLUMN_MAP[column] || 'sm.movement_date';

    const offset = (pageNum - 1) * limitNum;
    const rows = db
      .prepare(`${select}${where} ORDER BY ${sortColumn} ${order}, sm.id DESC LIMIT ? OFFSET ?`)
      .all(...params, limitNum, offset) as InvoiceReturnRow[];

    const countRow = db
      .prepare(`SELECT COUNT(*) as total FROM stock_movements sm
        JOIN items i ON sm.item_id = i.id
        JOIN warehouses w ON sm.warehouse_id = w.id
        LEFT JOIN invoices inv ON sm.reference_docno = inv.invoice_no
        WHERE sm.reference_doctype = 'RETURN' AND sm.quantity > 0${where}`)
      .get(...params) as { total: number };

    return { rows, total: countRow.total, pageNum, limitNum };
  }
}

export default InvoiceModel;
