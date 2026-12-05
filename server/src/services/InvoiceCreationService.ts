import Database from 'better-sqlite3';
import AccountingService from './accountingService';
import InvoiceModel from '../models/Invoice';
import StockMovementModel from '../models/StockMovement';
import { StockReservationModel } from '../models/StockReservation';
import ledgerUtils from '../utils/ledgerUtils';
import { PaymentRecordingService } from './PaymentRecordingService';
import { addCurrency, computeInvoiceGrandTotal, parseCurrency, subtractCurrency } from '../utils/currency';
import { isValidPaymentMethod } from './cashService';
import { claimIdempotencyKey, findIdempotencyRecord, findIdempotencyWarnings } from '../utils/idempotency';
import { generateDocNo } from '../utils/sequence';
import { BusinessRuleError } from '../utils/businessRuleError';
import { recordLedgerCreditDraws, recordStoreCreditDraws } from './storeCreditOwnership';
import type { InvoiceStatus } from '../types';
import type {
  InvoiceCreationInput,
  InvoiceCreationItemResult,
  InvoiceCreationPayment,
  InvoiceCreationResult,
} from './invoiceCreationTypes';

export class InvoiceCreationTotalMismatchError extends Error {
  constructor(clientTotal: number, computedTotal: number) {
    super(`total_amount disagrees with line items (client ${clientTotal.toFixed(2)} vs computed ${computedTotal.toFixed(2)})`);
    this.name = 'InvoiceCreationTotalMismatchError';
  }
}

export class InvoiceCreationPaymentMethodError extends Error {
  constructor(method?: string) {
    super(`Invalid payment_method "${method ?? ''}" — use Cash, Bank, Easypaisa, JazzCash or Upaisa`);
    this.name = 'InvoiceCreationPaymentMethodError';
  }
}

export class InvoiceCreationCreditError extends Error {
  constructor(offset: number, available: number) {
    super(`Credit offset (${offset.toFixed(2)}) exceeds available credit balance (${available.toFixed(2)})`);
    this.name = 'InvoiceCreationCreditError';
  }
}

export class InvoiceCreationOffsetError extends Error {
  constructor(applied: number, total: number) {
    super(`Payment + credit offset (${applied.toFixed(2)}) exceeds invoice total (${total.toFixed(2)})`);
    this.name = 'InvoiceCreationOffsetError';
  }
}

export class InvoiceCreationIdempotencyError extends Error {
  constructor() {
    super('Idempotency-Key was already used with a different request payload');
    this.name = 'InvoiceCreationIdempotencyError';
  }
}

/** What `prepareDraft` decides before the transaction opens. */
type InvoiceDraft = {
  readonly totalAmount: number;
  readonly legs: readonly InvoiceCreationPayment[];
  readonly creditOffset: number;
  readonly paidAmount: number;
  readonly balanceAmount: number;
  readonly status: InvoiceStatus;
  readonly dueDate: string | null | undefined;
};

type LineConsumptions = Array<{
  itemId: number;
  consumption: Array<{ batchId: number | null; consumed: number }>;
}>;

/** What `consumeInvoiceItems` hands back to the transaction. */
type ConsumedInvoiceItems = {
  itemResults: InvoiceCreationItemResult[];
  consumptions: LineConsumptions;
  cogsAmount: number;
  warnings: string[];
  backdatedBeforeReceipt: boolean;
};

type ExistingInvoiceRow = {
  id: number;
  invoice_no: string;
  total_amount: number;
  paid_amount: number;
  balance_amount: number;
};

/**
 * Resolve a due date from the customer's payment terms.
 *
 * `customers.payment_terms_days` is the canonical numeric term (default 14,
 * set by `add-customer-ar-fields.sql`). If it is absent, fall back to the
 * `payment_terms` row flagged `is_default`, then to 0 days — "due on receipt"
 * is the safer default than inventing a term.
 *
 * This used to add a hardcoded 15 days, which contradicted the seeded default
 * of 14: every invoice without an explicit due date aged one day faster than
 * the customer's terms said.
 */
export function resolveDueDate(
  db: Database.Database,
  customerId: number,
  invoiceDate: string,
): string {
  const customer = db.prepare(
    'SELECT payment_terms_days FROM customers WHERE id = ?',
  ).get(customerId) as { payment_terms_days: number | null } | undefined;

  let days = customer?.payment_terms_days ?? null;

  if (days === null || days === undefined) {
    const fallback = db.prepare(
      'SELECT days FROM payment_terms WHERE is_default = 1 AND is_active = 1 ORDER BY id LIMIT 1',
    ).get() as { days: number } | undefined;
    days = fallback?.days ?? 0;
  }

  const date = new Date(`${invoiceDate}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + Number(days));
  return date.toISOString().slice(0, 10);
}

function validateInput(input: InvoiceCreationInput): void {
  if (!Number.isSafeInteger(input.customerId) || input.customerId <= 0) throw new BusinessRuleError(400, 'Invalid customer_id');
  if (!input.invoiceDate) throw new BusinessRuleError(400, 'invoice_date is required');
  if (input.items.length === 0) throw new BusinessRuleError(400, 'At least one invoice item is required');
  for (const item of input.items) {
    if (!Number.isSafeInteger(item.item_id) || item.item_id <= 0) throw new BusinessRuleError(400, 'Invalid item_id in invoice items');
    if (!Number.isFinite(item.quantity) || item.quantity <= 0) throw new BusinessRuleError(400, 'Invalid quantity in invoice items');
    if (!Number.isFinite(item.unit_price) || item.unit_price < 0) throw new BusinessRuleError(400, 'Invalid unit_price in invoice items');
  }
}

function invoicePaymentLegs(input: InvoiceCreationInput): { legs: readonly InvoiceCreationPayment[]; legsTotal: number } {
  const legs: readonly InvoiceCreationPayment[] = input.payments !== undefined
    ? input.payments
    : input.recordPayment && input.payment
      ? [input.payment]
      : [];

  let legsTotal = 0;
  for (const leg of legs) {
    const legAmount = parseCurrency(leg.amount);
    if (legAmount < 0) throw new BusinessRuleError(400, 'Payment amounts must be non-negative');
    if (legAmount > 0 && !isValidPaymentMethod(leg.payment_method ?? 'Cash')) {
      throw new InvoiceCreationPaymentMethodError(leg.payment_method);
    }
    // addCurrency, not `+=`: summing several 2dp legs in floating point
    // can land a cent low and flip a fully-settled invoice to
    // 'Partially Paid'.
    legsTotal = addCurrency(legsTotal, legAmount);
  }

  return { legs, legsTotal };
}

export class InvoiceCreationService {
  constructor(private readonly db: Database.Database) {}

  create(input: InvoiceCreationInput): InvoiceCreationResult {
    const draft = this.prepareDraft(input);
    const transaction = this.db.transaction((): InvoiceCreationResult =>
      this.createInTransaction(input, draft),
    );
    return transaction();
  }

  /**
   * Everything the write path needs, decided before a transaction opens:
   * validation, line totals, payment legs, the credit bound and the due date.
   * A refusal here writes nothing, because nothing has started yet.
   */
  private prepareDraft(input: InvoiceCreationInput): InvoiceDraft {
    validateInput(input);

    const totalAmount = computeInvoiceGrandTotal([...input.items], {
      discount_scope: input.discountScope,
      discount_type: input.discountType,
      discount_value: input.discountValue,
    });
    if (input.totalAmount !== undefined && Math.abs(input.totalAmount - totalAmount) > 0.01) {
      throw new InvoiceCreationTotalMismatchError(input.totalAmount, totalAmount);
    }

    const { legs, legsTotal } = invoicePaymentLegs(input);

    const creditOffset = parseCurrency(input.creditOffset);
    if (creditOffset < 0) throw new BusinessRuleError(400, 'Credit offset must be non-negative');
    if (legsTotal + creditOffset > totalAmount + 0.01) {
      throw new InvoiceCreationOffsetError(legsTotal + creditOffset, totalAmount);
    }

    const paidAmount = addCurrency(legsTotal, creditOffset);
    const balanceAmount = subtractCurrency(totalAmount, paidAmount);
    const status = input.status ?? (paidAmount >= totalAmount ? 'Paid' : paidAmount > 0 ? 'Partially Paid' : 'Unpaid');
    const dueDate = input.dueDate == null
      ? resolveDueDate(this.db, input.customerId, input.invoiceDate)
      : input.dueDate;

    return { totalAmount, legs, creditOffset, paidAmount, balanceAmount, status, dueDate };
  }

  /**
   * The one write path for every invoice surface. The steps run in this order
   * on purpose, and all of them share the caller's transaction: replay,
   * references, invoice row, stock, GL, payment legs, credit offset, tail.
   */
  private createInTransaction(input: InvoiceCreationInput, draft: InvoiceDraft): InvoiceCreationResult {
    // The closed-period rule is the stronger and more specific one, and it
    // must keep precedence: a date inside a closed period is rejected as
    // such even when it is also retroactive, otherwise the user is told
    // about FIFO ordering when the real blocker is that the period is shut.
    AccountingService.assertPeriodNotClosed(
      this.db, input.invoiceDate, `Invoice dated ${input.invoiceDate}`,
    );

    const replay = this.replayInvoice(input);
    if (replay) return replay;

    this.assertReferencesExist(input);
    this.assertCreditOffset(input, draft.creditOffset);

    const invoiceNo = input.invoiceNo || generateDocNo(this.db, 'INV', 5);
    const invoiceId = InvoiceModel.createInvoice(this.db, {
      invoice_no: invoiceNo,
      customer_id: input.customerId,
      customer_name: input.customerName,
      so_id: input.soId,
      source_type: input.source,
      quotation_id: input.quotationId,
      invoice_date: input.invoiceDate,
      due_date: draft.dueDate ?? undefined,
      status: draft.status,
      total_amount: draft.totalAmount,
      paid_amount: draft.paidAmount,
      balance_amount: draft.balanceAmount,
      credit_offset: draft.creditOffset,
      notes: input.notes,
      terms: input.terms,
      discount_scope: input.discountScope,
      discount_type: input.discountType,
      discount_value: input.discountValue,
      items: input.items.map((item) => ({
        item_id: item.item_id,
        quantity: item.quantity,
        unit_price: item.unit_price,
        tax_rate: item.tax_rate,
        discount_type: item.discount_type,
        discount_value: item.discount_value,
        amount: item.amount,
      })),
    }, input.userId);

    const lineWarehouses = this.resolveLineWarehouses(input.items, input.warehouseId);
    const consumed = this.consumeInvoiceItems(invoiceId, invoiceNo, input, lineWarehouses);
    if (consumed.backdatedBeforeReceipt) {
      // ACCT-006: mark the invoice so the Backdated sales exception report
      // can list the population.
      this.db.prepare('UPDATE invoices SET backdated_before_receipt = 1 WHERE id = ?').run(invoiceId);
    }

    this.postInvoiceAccounting(input, draft.totalAmount, invoiceId, invoiceNo, consumed);
    const { paymentId, paymentNo } = this.recordPaymentLegs(draft.legs, invoiceId, input);
    this.applyCreditOffset(input, { invoiceId, invoiceNo }, draft.creditOffset);
    this.finishInvoice(input, invoiceId, invoiceNo, consumed.warnings);

    return {
      invoiceId,
      invoiceNo,
      totalAmount: draft.totalAmount,
      paidAmount: draft.paidAmount,
      balanceAmount: draft.balanceAmount,
      taxAmount: InvoiceModel.getInvoiceTaxTotal(this.db, invoiceId),
      cogsAmount: parseCurrency(consumed.cogsAmount),
      paymentId,
      paymentNo,
      replayed: false,
      items: consumed.itemResults,
      warnings: consumed.warnings,
    };
  }

  /** The customer and every line item must exist before any row is written. */
  private assertReferencesExist(input: InvoiceCreationInput): void {
    if (!this.db.prepare('SELECT id FROM customers WHERE id = ?').get(input.customerId)) {
      throw new BusinessRuleError(404, `Customer ${input.customerId} not found`);
    }
    const itemIds = [...new Set(input.items.map(item => item.item_id))];
    const foundItems = this.db.prepare<[string], { id: number }>(
      'SELECT id FROM items WHERE id IN (SELECT value FROM json_each(?))',
    ).all(JSON.stringify(itemIds));
    const foundIds = new Set(foundItems.map(item => item.id));
    const missingId = itemIds.find(id => !foundIds.has(id));
    if (missingId !== undefined) throw new BusinessRuleError(404, `Item ${missingId} not found`);
  }

  /** Customer ledger, GL and COGS for the invoice that was just written. */
  private postInvoiceAccounting(
    input: InvoiceCreationInput,
    totalAmount: number,
    invoiceId: number,
    invoiceNo: string,
    consumed: ConsumedInvoiceItems,
  ): void {
    InvoiceModel.denormalizeExpiryInfo(invoiceId, consumed.consumptions, this.db);
    InvoiceModel.createLedgerEntry(this.db, input.customerId, 'INVOICE', invoiceNo, input.invoiceDate, totalAmount, 0, `Invoice ${invoiceNo}`);
    AccountingService.postInvoiceEntry(this.db, { invoiceId, invoiceNo, totalAmount, invoiceDate: input.invoiceDate, userId: input.userId, taxAmount: InvoiceModel.getInvoiceTaxTotal(this.db, invoiceId) });
    if (consumed.cogsAmount > 0) AccountingService.postCOGSEntry(this.db, { invoiceId, invoiceNo, cogsAmount: parseCurrency(consumed.cogsAmount), invoiceDate: input.invoiceDate, userId: input.userId });
  }

  /** Tail of the transaction: caller hook, ledger rebuild, draft, idempotency. */
  private finishInvoice(
    input: InvoiceCreationInput,
    invoiceId: number,
    invoiceNo: string,
    warnings: string[],
  ): void {
    if (input.afterCreate) input.afterCreate(invoiceId, invoiceNo);
    ledgerUtils.rebuildLedgerBalances(input.customerId, this.db);
    ledgerUtils.recalcCustomerBalanceFromLedger(input.customerId, this.db);
    if (input.draftId) this.db.prepare('DELETE FROM invoice_drafts WHERE id = ?').run(input.draftId);
    if (input.idempotency) {
      // BUG-013 R1/R2: record the warnings with the key inside the same
      // transaction, so a retry of a LOST response returns the same notices
      // the first caller was sent instead of an empty list.
      claimIdempotencyKey(
        this.db, input.idempotency.scope, input.idempotency.key, input.idempotency.hash, invoiceId, warnings,
      );
    }
  }

  /**
   * ACCT-006: the warehouse each line will draw from is resolved first so
   * the retroactivity guard can be applied per line BEFORE anything is
   * consumed. Rejecting here rolls back the whole transaction, so a
   * refusal leaves no partial stock, ledger or GL write behind.
   */
  private resolveLineWarehouses(
    items: InvoiceCreationInput['items'],
    defaultWarehouseId: number | undefined
  ): Array<{ itemId: number; warehouseId: number }> {
    const lineWarehouses: Array<{ itemId: number; warehouseId: number }> = [];
    for (const item of items) {
      const warehouseId = item.warehouse_id || defaultWarehouseId || InvoiceModel.findWarehouseForItem(this.db, item.item_id, item.quantity);
      lineWarehouses.push({ itemId: item.item_id, warehouseId });
    }
    return lineWarehouses;
  }

  private assertLineConsumable(
    item: InvoiceCreationInput['items'][number],
    warehouseId: number,
  ): ReturnType<typeof StockReservationModel.getActiveById> {
    if (item.reservation_id === undefined) return undefined;
    const reservation = StockReservationModel.getActiveById(item.reservation_id, this.db);
    if (!reservation) {
      throw new BusinessRuleError(409, `Reservation ${item.reservation_id} is not active or does not exist`);
    }
    if (reservation.item_id !== item.item_id || reservation.warehouse_id !== warehouseId) {
      throw new BusinessRuleError(409, `Reservation ${item.reservation_id} does not belong to this item and warehouse`);
    }
    if (reservation.quantity_reserved < item.quantity) {
      throw new BusinessRuleError(409, `Reservation ${item.reservation_id} reserves only ${reservation.quantity_reserved}, but ${item.quantity} were sold`);
    }
    return reservation;
  }

  private createInvoiceLine(
    invoiceId: number,
    item: InvoiceCreationInput['items'][number],
  ): number {
    return InvoiceModel.createInvoiceItem(this.db, invoiceId, {
      item_id: item.item_id,
      quantity: item.quantity,
      unit_price: item.unit_price,
      tax_rate: item.tax_rate,
      discount_type: item.discount_type,
      discount_value: item.discount_value,
      amount: item.amount,
      reservation_id: item.reservation_id,
    });
  }

  private consumeLineAgainstReservation(
    reservation: NonNullable<ReturnType<typeof StockReservationModel.getActiveById>>,
    item: InvoiceCreationInput['items'][number],
  ): ReturnType<typeof StockMovementModel.consumeAgainstReservation> {
    const consumption = StockMovementModel.consumeAgainstReservation(reservation, item.quantity, this.db);
    StockReservationModel.markConsumedPartial(this.db, reservation, item.quantity);
    return consumption;
  }

  private consumeLineForSale(
    item: InvoiceCreationInput['items'][number],
    warehouseId: number,
    invoiceDate: string,
  ): ReturnType<typeof StockMovementModel.consumeForSale> {
    return StockMovementModel.consumeForSale(item.item_id, warehouseId, item.quantity, this.db, invoiceDate);
  }

  private recordLineMovement(
    item: InvoiceCreationInput['items'][number],
    warehouseId: number,
    invoiceNo: string,
    invoiceDate: string,
    source: InvoiceCreationInput['source'],
    userId: number,
    consumption: ReturnType<typeof StockMovementModel.consumeAgainstReservation>,
  ): { batchIds: Array<number | null>; cogsAmount: number } {
    const batchIds: Array<number | null> = [];
    let cogsAmount = 0;
    for (const entry of consumption) {
      StockMovementModel.recordMovement({
        item_id: item.item_id,
        warehouse_id: warehouseId,
        movement_type: 'SALE',
        quantity: -entry.consumed,
        unit_cost: entry.unitCost,
        reference_doctype: source === 'POS' ? 'POS' : 'INVOICE',
        reference_docno: invoiceNo,
        remarks: source === 'POS' ? `POS Sale: ${invoiceNo}` : `Sold via Invoice ${invoiceNo}`,
        movement_date: invoiceDate,
        batch_id: entry.batchId ?? undefined,
      }, userId, this.db);
      batchIds.push(entry.batchId);
      cogsAmount += entry.consumed * entry.unitCost;
    }
    return { batchIds, cogsAmount };
  }

  private appendLineWarnings(
    item: InvoiceCreationInput['items'][number],
    invoiceDate: string,
    backdatedBeforeReceipt: boolean,
    firstReceiptDate: string | null,
    warnings: string[],
  ): boolean {
    if (!backdatedBeforeReceipt) return false;
    const itemName = (this.db.prepare('SELECT item_name FROM items WHERE id = ?').get(item.item_id) as
      | { item_name: string }
      | undefined)?.item_name ?? `item ${item.item_id}`;
    warnings.push(
      `Item ${itemName}: invoice date ${invoiceDate} is before the item's first purchase receipt in this warehouse (${firstReceiptDate ?? 'unknown'}). ` +
      `Stock was consumed from later receipts at their recorded cost — verify the documents.`
    );
    return true;
  }

  /**
   * Insert the invoice lines, consume FIFO batches for each, and record one
   * stock movement per consumed batch. Returns the COGS total the caller
   * posts to the GL.
   */
  private consumeInvoiceItems(
    invoiceId: number,
    invoiceNo: string,
    input: InvoiceCreationInput,
    lineWarehouses: Array<{ itemId: number; warehouseId: number }>
  ): ConsumedInvoiceItems {
    const itemResults: InvoiceCreationItemResult[] = [];
    const consumptions: LineConsumptions = [];
    const warnings: string[] = [];
    let cogsAmount = 0;
    let backdatedBeforeReceipt = false;

    for (let index = 0; index < input.items.length; index++) {
      const item = input.items[index];
      const warehouseId = lineWarehouses[index].warehouseId;
      const reservation = this.assertLineConsumable(item, warehouseId);
      const invoiceItemId = this.createInvoiceLine(invoiceId, item);
      const sale = reservation
        ? { consumption: this.consumeLineAgainstReservation(reservation, item), backdatedBeforeReceipt: false, firstReceiptDate: null, warnings: [] }
        : this.consumeLineForSale(item, warehouseId, input.invoiceDate);

      InvoiceModel.recordLineBinDraw(this.db, invoiceItemId, sale.consumption);
      warnings.push(...sale.warnings);
      backdatedBeforeReceipt = this.appendLineWarnings(
        item, input.invoiceDate, sale.backdatedBeforeReceipt, sale.firstReceiptDate, warnings,
      ) || backdatedBeforeReceipt;

      const recorded = this.recordLineMovement(
        item, warehouseId, invoiceNo, input.invoiceDate, input.source, input.userId, sale.consumption,
      );
      cogsAmount += recorded.cogsAmount;
      consumptions.push({ itemId: item.item_id, consumption: sale.consumption });
      itemResults.push({
        itemId: item.item_id,
        quantity: item.quantity,
        unitPrice: item.unit_price,
        amount: parseCurrency(item.quantity * item.unit_price),
        warehouseId,
        batchIds: recorded.batchIds,
      });
    }

    return { itemResults, consumptions, cogsAmount, warnings, backdatedBeforeReceipt };
  }

  /**
   * Record the payment legs. One entry per leg, each through the single
   * existing recording path so the method whitelist, period guard,
   * allocation, status refresh and GL posting stay in one place.
   */
  private recordPaymentLegs(
    legs: readonly InvoiceCreationPayment[],
    invoiceId: number,
    input: InvoiceCreationInput
  ): { paymentId: number | null; paymentNo: string | null } {
    let paymentId: number | null = null;
    let paymentNo: string | null = null;
    for (const leg of legs) {
      const legAmount = parseCurrency(leg.amount);
      if (legAmount <= 0) continue;
      const recorded = new PaymentRecordingService(this.db).recordCustomerPayment({
        mode: 'INVOICE_SETTLEMENT',
        customerId: input.customerId,
        paymentDate: leg.payment_date || input.invoiceDate,
        amount: legAmount,
        paymentMethod: leg.payment_method || 'Cash',
        referenceNo: leg.reference_no,
        notes: leg.notes,
        userId: input.userId,
        allocations: [{ invoiceId, amount: legAmount }],
      });
      paymentId = paymentId ?? recorded.paymentId;
      paymentNo = paymentNo ?? recorded.paymentNo;
    }
    return { paymentId, paymentNo };
  }

  private replayInvoice(input: InvoiceCreationInput): InvoiceCreationResult | undefined {
    if (input.idempotency) {
      const existing = findIdempotencyRecord(this.db, input.idempotency.scope, input.idempotency.key);
      if (existing) {
        if (existing.request_hash !== input.idempotency.hash) throw new InvoiceCreationIdempotencyError();
        if (existing.resource_id !== null) {
          return this.resultFromExisting(
            existing.resource_id, true,
            findIdempotencyWarnings(this.db, input.idempotency.scope, input.idempotency.key),
          );
        }
      }
    }

    return undefined;
  }

  private assertCreditOffset(input: InvoiceCreationInput, creditOffset: number): void {
    if (creditOffset > 0) {
      const customer = this.db.prepare(`
        SELECT current_balance, COALESCE(credit_balance, 0) AS credit_balance
        FROM customers WHERE id = ?
      `).get(input.customerId) as { current_balance: number; credit_balance: number } | undefined;
      const available = Math.max(0, customer?.credit_balance ?? 0) + Math.abs(Math.min(0, customer?.current_balance ?? 0));
      if (creditOffset > available + 0.005) throw new InvoiceCreationCreditError(creditOffset, available);
    }

  }

  private applyCreditOffset(input: InvoiceCreationInput, invoice: { readonly invoiceId: number; readonly invoiceNo: string }, creditOffset: number): void {
    const { invoiceId, invoiceNo } = invoice;
    if (creditOffset > 0) {
      AccountingService.postCreditOffsetEntry(this.db, { invoiceId, invoiceNo, amount: creditOffset, invoiceDate: input.invoiceDate, customerId: input.customerId, userId: input.userId });
      const customer = this.db.prepare('SELECT COALESCE(credit_balance, 0) AS credit_balance FROM customers WHERE id = ?').get(input.customerId) as { credit_balance: number };
      const poolApplied = Math.min(creditOffset, Math.max(0, customer.credit_balance));
      if (poolApplied > 0) {
        recordStoreCreditDraws(this.db, input.customerId, invoiceId, poolApplied);
        this.db.prepare('UPDATE customers SET credit_balance = MAX(0, credit_balance - ?) WHERE id = ?').run(poolApplied, input.customerId);
        InvoiceModel.createLedgerEntry(this.db, input.customerId, 'CREDIT', `CREDIT-${invoiceNo}`, input.invoiceDate, 0, poolApplied, `Store credit applied to Invoice ${invoiceNo}`);
      }
      if (creditOffset > poolApplied) recordLedgerCreditDraws(this.db, input.customerId, invoiceId, invoiceNo,
        creditOffset - poolApplied, input.invoiceDate, input.userId);
    }
  }

  private resultFromExisting(invoiceId: number, replayed: boolean, warnings: string[] = []): InvoiceCreationResult {
    const row = this.db.prepare('SELECT id, invoice_no, total_amount, paid_amount, balance_amount FROM invoices WHERE id = ?').get(invoiceId) as ExistingInvoiceRow | undefined;
    if (!row) throw new Error(`Invoice ${invoiceId} not found for idempotency replay`);
    return { invoiceId: row.id, invoiceNo: row.invoice_no, totalAmount: numberValue(row.total_amount), paidAmount: numberValue(row.paid_amount), balanceAmount: numberValue(row.balance_amount), taxAmount: 0, cogsAmount: 0, paymentId: null, paymentNo: null, replayed, items: [], warnings };
  }
}

function numberValue(value: number | null | undefined): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}
