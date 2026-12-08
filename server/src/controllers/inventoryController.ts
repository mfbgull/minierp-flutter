import { listPagination, listPageQuery, listRequestQuery } from '../utils/controllerPagination';
import { Request, Response } from 'express';
import { getQueryInteger, getQueryParam, getRouteParam } from '../utils/queryUtils';
import ItemModel from '../models/Item';
import WarehouseModel from '../models/Warehouse';
import StockMovementModel from '../models/StockMovement';
import PhysicalCountModel from '../models/PhysicalCount';
import { StockReservationModel, type StockReservation } from '../models/StockReservation';
import { AuthRequest } from '../types';
import { logCRUD, ActionType } from '../services/activityLogger';
import AccountingService from '../services/accountingService';
import db from '../config/database';
import logger from '../utils/logger';
import { errorMessage } from '../utils/errorMessage';
import { SqlParam } from '../utils/sqlTypes';
import { BusinessRuleError, handleBusinessError } from '../utils/businessRuleError';
import { roundQty, qtyEpsilon } from '../utils/quantity';
import { roundCurrency } from '../utils/currency';

/** Ceil a quantity to the persisted DECIMAL(15,3) grid, so a value the DB CHECK
 *  would reject is never mistaken for an exact fit. Keeps roundQty for the
 *  values themselves; this is only the comparison ceiling. */
function ceilQty(value: number): number {
  const step = qtyEpsilon();
  // Nudge by a sub-precision residue so exact grid values (5 -> 5, not 5.001)
  // are not pushed up by IEEE error, then ceil. 1e-9 is far below the smallest
  // distinguishable difference, so it cannot hide a real excess like 5.0001.
  return Math.ceil((value - 1e-9) / step) * step;
}
import {
  claimIdempotencyKey,
  hashRequestPayload,
  startRequiredIdempotentRequest,
} from '../utils/idempotency';

const STOCK_MOVEMENT_CREATE_SCOPE = 'inventory.stock-movements.create';
const STOCK_TRANSFER_CREATE_SCOPE = 'inventory.stock-transfers.create';

/**
 * Enforce the ACCT-008 mandate + replay for the two inventory writes.
 * Returns `{ done: true }` after writing the error or replay response, so the
 * caller returns immediately; otherwise returns the key to claim.
 */
function beginRequiredInventoryWrite(
  req: AuthRequest, res: Response, scope: string,
): { done: true } | { done: false; key: string | null } {
  const hash = hashRequestPayload(req.body);
  const start = startRequiredIdempotentRequest(db, req.headers as Record<string, unknown>, scope, hash);
  if (start.kind === 'error') {
    res.status(start.status).json({ error: start.message });
    return { done: true };
  }
  if (start.kind === 'replay') {
    res.set('X-Idempotent-Replay', 'true');
    res.status(201).json(StockMovementModel.getById(start.resourceId, db));
    return { done: true };
  }
  return { done: false, key: start.key };
}

/** Same for the transfer route, whose replay body is the `{success,data}` envelope. */
function beginRequiredTransferWrite(
  req: AuthRequest, res: Response,
): { done: true } | { done: false; key: string | null } {
  const hash = hashRequestPayload(req.body);
  const start = startRequiredIdempotentRequest(db, req.headers as Record<string, unknown>, STOCK_TRANSFER_CREATE_SCOPE, hash);
  if (start.kind === 'error') {
    res.status(start.status).json({ error: start.message });
    return { done: true };
  }
  if (start.kind === 'replay') {
    res.set('X-Idempotent-Replay', 'true');
    res.status(201).json({ success: true, data: { out: { id: start.resourceId } }, error: null });
    return { done: true };
  }
  return { done: false, key: start.key };
}

function getItems(req: Request, res: Response): void {
  try {
    const { page, limit } = listPageQuery(req.query);
    const search = getQueryParam(req.query.search);
    const category = getQueryParam(req.query.category);
    const sortBy = getQueryParam(req.query.sortBy);
    const sortOrder = getQueryParam(req.query.sortOrder);
    const lowStock = getQueryParam(req.query.low_stock);
    const isRawMaterial = getQueryParam(req.query.is_raw_material);
    const isFinishedGood = getQueryParam(req.query.is_finished_good);
    const sellableOnly = getQueryParam(req.query.sellable_only);

    const truthy = (v: string | undefined) =>
      v === '1' || v?.toLowerCase() === 'true';

    const { rows, total, pageNum, limitNum } = ItemModel.getAll({
      search: search || undefined,
      category: category || undefined,
      lowStock: truthy(lowStock),
      is_raw_material: isRawMaterial === undefined ? undefined : truthy(isRawMaterial),
      is_finished_good: isFinishedGood === undefined ? undefined : truthy(isFinishedGood),
      sellableOnly: truthy(sellableOnly),
      sortBy: sortBy || undefined,
      sortOrder: sortOrder || undefined,
      page,
      limit
    }, db);

    res.json({
      success: true,
      data: rows,
      pagination: listPagination(total, pageNum, limitNum)
    });
  } catch (error) {
    logger.error('Get items error:', error);
    res.status(500).json({ error: 'Failed to fetch items' });
  }
}

function getItem(req: Request, res: Response): void {
  try {
    const item = ItemModel.getById(Number(req.params.id), db);

    if (!item) {
      res.status(404).json({ error: 'Item not found' });
      return;
    }

    const stockByWarehouse = ItemModel.getStockByWarehouse(item.id, db);

    res.json({
      ...item,
      stock_by_warehouse: stockByWarehouse
    });
  } catch (error) {
    logger.error('Get item error:', error);
    res.status(500).json({ error: 'Failed to fetch item' });
  }
}

type NumericFieldResult =
  | { ok: true; value: number | undefined }
  | { ok: false; error: string };

type WarehouseFieldResult =
  | { ok: true; id: number | undefined }
  | { ok: false; error: string };

function parseOptionalNonNegative(raw: unknown, field: string): NumericFieldResult {
  if ((typeof raw !== 'number' && typeof raw !== 'string') || raw === '') {
    return { ok: false, error: `${field} must be a non-negative number` };
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    return { ok: false, error: `${field} must be a non-negative number` };
  }
  return { ok: true, value };
}

function resolveOpeningWarehouse(raw: unknown): WarehouseFieldResult {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, id: WarehouseModel.getDefaultWarehouse(db)?.id };
  }
  if (typeof raw !== 'number' && typeof raw !== 'string') {
    return { ok: false, error: 'warehouse_id must be a positive integer' };
  }
  const warehouseId = Number(raw);
  const warehouse = Number.isInteger(warehouseId) && warehouseId > 0
    ? WarehouseModel.getById(db, warehouseId)
    : undefined;
  if (!warehouse || warehouse.is_active === 0) {
    return { ok: false, error: 'warehouse_id must reference an active warehouse' };
  }
  return { ok: true, id: warehouseId };
}

type OpeningStockPlan =
  | { ok: true; openingQty: number; standardCost: number | undefined; openingWarehouseId: number | undefined }
  | { ok: false; error: string };

function planOpeningStock(
  body: Record<string, unknown>,
  hasCurrentStock: boolean,
  hasStandardCost: boolean
): OpeningStockPlan {
  const currentStock = hasCurrentStock
    ? parseOptionalNonNegative(body.current_stock, 'current_stock')
    : { ok: true as const, value: undefined };
  if (!currentStock.ok) return { ok: false, error: currentStock.error };
  const openingQty = currentStock.value ?? 0;

  const standardCostField = hasStandardCost
    ? parseOptionalNonNegative(body.standard_cost, 'standard_cost')
    : { ok: true as const, value: undefined };
  if (!standardCostField.ok) return { ok: false, error: standardCostField.error };
  const standardCost = standardCostField.value;

  if (openingQty > 0 && (standardCost === undefined || standardCost <= 0)) {
    return { ok: false, error: 'standard_cost must be greater than 0 when current_stock is greater than 0' };
  }

  if (openingQty === 0) {
    return { ok: true, openingQty, standardCost, openingWarehouseId: undefined };
  }

  const warehouse = resolveOpeningWarehouse(body.warehouse_id);
  if (!warehouse.ok) return { ok: false, error: warehouse.error };
  if (warehouse.id === undefined) {
    return { ok: false, error: 'An active warehouse is required when current_stock is greater than 0' };
  }
  return { ok: true, openingQty, standardCost, openingWarehouseId: warehouse.id };
}

function createItem(req: AuthRequest, res: Response): void {
  try {
    const { item_code, item_name } = req.body;

    if (!item_code || !item_name) {
      res.status(400).json({ error: 'Item code and name are required' });
      return;
    }

    const existing = ItemModel.getByCode(item_code, db);
    if (existing) {
      res.status(400).json({ error: 'Item code already exists' });
      return;
    }

    const hasCurrentStock = Object.prototype.hasOwnProperty.call(req.body, 'current_stock');
    const hasStandardCost = Object.prototype.hasOwnProperty.call(req.body, 'standard_cost');
    const plan = planOpeningStock(req.body, hasCurrentStock, hasStandardCost);
    if (!plan.ok) {
      res.status(400).json({ error: plan.error });
      return;
    }
    const { openingQty, standardCost, openingWarehouseId } = plan;

    const itemData = {
      ...req.body,
      ...(hasCurrentStock ? { current_stock: openingQty } : {}),
      ...(standardCost !== undefined ? { standard_cost: standardCost } : {}),
      ...(openingWarehouseId !== undefined ? { warehouse_id: openingWarehouseId } : {}),
    };

    const create = db.transaction(() => {
      const itemId = ItemModel.create(itemData, req.user!.id, db);
      if (openingQty > 0) {
        if (openingWarehouseId === undefined) {
          throw new Error('Opening stock warehouse was not resolved');
        }
        StockMovementModel.recordMovement({
          item_id: itemId,
          warehouse_id: openingWarehouseId,
          quantity: openingQty,
          unit_cost: standardCost,
          movement_type: 'OPENING',
          reference_doctype: 'ITEM_CREATE',
          reference_docno: item_code,
          remarks: `Opening stock for new item ${item_code}`,
          movement_date: new Date().toISOString().split('T')[0],
        }, req.user!.id, db);
      }
      return itemId;
    });
    const itemId = create();

    logCRUD(ActionType.ITEM_CREATE, 'Item', itemId, `Created item: ${item_name}`, req.user!.id, {
      item_code,
      item_name,
      category: req.body.category
    });
    req.activityLogged = true;

    const newItem = ItemModel.getById(itemId, db);
    res.status(201).json(newItem);
  } catch (error) {
    if (error instanceof BusinessRuleError) {
      handleBusinessError(res, error, 'Create item');
      return;
    }
    logger.error('Create item error:', error);
    res.status(500).json({ error: 'Failed to create item' });
  }
}

function updateItem(req: AuthRequest, res: Response): void {
  try {
    const itemId = Number(req.params.id);
    const existingItem = ItemModel.getById(itemId, db);

    if (!existingItem) {
      res.status(404).json({ error: 'Item not found' });
      return;
    }

    ItemModel.update(itemId, req.body, db);

    // Log item update using activity logger
    logCRUD(ActionType.ITEM_UPDATE, 'Item', itemId, `Updated item: ${req.body.item_name || existingItem.item_name}`, req.user!.id, {
      changes: Object.keys(req.body)
    });
    req.activityLogged = true;

    const updatedItem = ItemModel.getById(itemId, db);
    res.json(updatedItem);
  } catch (error) {
    if (error instanceof BusinessRuleError) {
      handleBusinessError(res, error, 'Update item');
      return;
    }
    logger.error('Update item error:', error);
    res.status(500).json({ error: 'Failed to update item' });
  }
}

function deleteItem(req: AuthRequest, res: Response): void {
  try {
    const itemId = Number(req.params.id);
    const item = ItemModel.getById(itemId, db);

    if (!item) {
      res.status(404).json({ error: 'Item not found' });
      return;
    }

    // Check stock_balances (authoritative stock count) instead of item.current_stock
    const totalStock = db.prepare(`
      SELECT COALESCE(SUM(quantity_physical), 0) as total FROM stock_balances WHERE item_id = ?
    `).get(itemId) as { total: number } | undefined;

    if (totalStock && totalStock.total > 0) {
      res.status(400).json({ error: `Cannot delete item with existing stock (${totalStock.total} units)` });
      return;
    }

    // Soft-delete (SHORTCOMINGS-FIX 4.2): stamp deleted_at + deactivate
    // so the row can be restored instead of being lost forever.
    ItemModel.delete(itemId, req.user!.id, db);

    // Log item deletion using activity logger
    logCRUD(ActionType.ITEM_DELETE, 'Item', itemId, `Deleted item: ${item.item_name}`, req.user!.id, {
      item_code: item.item_code
    });
    req.activityLogged = true;

    res.json({ success: true, message: 'Item deleted successfully' });
  } catch (error) {
    logger.error('Delete item error:', error);
    res.status(500).json({ error: 'Failed to delete item' });
  }
}

function getCategories(req: Request, res: Response): void {
  try {
    const categories = ItemModel.getCategories(db);
    res.json(categories);
  } catch (error) {
    logger.error('Get categories error:', error);
    res.status(500).json({ error: 'Failed to fetch categories' });
  }
}

function getLowStock(req: Request, res: Response): void {
  try {
    const items = ItemModel.getLowStock(db);
    res.json(items);
  } catch (error) {
    logger.error('Get low stock error:', error);
    res.status(500).json({ error: 'Failed to fetch low stock items' });
  }
}

function getUnitsOfMeasure(req: Request, res: Response): void {
  try {
    const uoms = ItemModel.getUnitsOfMeasure(db);
    res.json(uoms);
  } catch (error) {
    logger.error('Get units of measure error:', error);
    res.status(500).json({ error: 'Failed to fetch units of measure' });
  }
}

function getWarehouses(req: Request, res: Response): void {
  try {
    const warehouses = WarehouseModel.getStockSummary(db);
    res.json({
      success: true,
      data: warehouses
    });
  } catch (error) {
    logger.error('Get warehouses error:', error);
    res.status(500).json({ error: 'Failed to fetch warehouses' });
  }
}

function getWarehouse(req: Request, res: Response): void {
  try {
    const warehouse = WarehouseModel.getById(db, Number(req.params.id));

    if (!warehouse) {
      res.status(404).json({ error: 'Warehouse not found' });
      return;
    }

    const stockSummary = WarehouseModel.getStockSummary(db);

    res.json({
      ...warehouse,
      stock_summary: stockSummary
    });
  } catch (error) {
    logger.error('Get warehouse error:', error);
    res.status(500).json({ error: 'Failed to fetch warehouse' });
  }
}

/**
 * GET /api/inventory/locations?warehouse_id=N
 *
 * List the bins of one warehouse. The return flow needs this list to ask the
 * user which bin receives a line that has no recorded draw. A bin stays
 * selectable at zero stock, because the customer can bring goods back to a bin
 * the sale emptied.
 */
function getLocations(req: Request, res: Response): void {
  try {
    const warehouseId = getQueryInteger(req.query.warehouse_id);
    if (!Number.isInteger(warehouseId) || warehouseId <= 0) {
      res.status(400).json({ error: 'warehouse_id must be a positive integer' });
      return;
    }

    const locations = db.prepare(`
      SELECT id as location_id, warehouse_id, location_code, location_name, is_active
      FROM locations
      WHERE warehouse_id = ?
      ORDER BY id
    `).all(warehouseId);

    res.json({ success: true, data: locations });
  } catch (error) {
    logger.error('Get locations error:', error);
    res.status(500).json({ error: 'Failed to fetch locations' });
  }
}

// Expired-stock plan Phase 4.1: system warehouse codes are reserved —
// the boot task and write-off flow resolve them by code, so a user-created
// warehouse squatting on one would break expiry detection. The UNIQUE
// constraint already blocks collisions with the seeded rows; this also
// blocks the codes when a system warehouse has been disabled/renamed.
const SYSTEM_WAREHOUSE_CODES = new Set(['EXPIRED', 'DAMAGED']);

function createWarehouse(req: AuthRequest, res: Response): void {
  try {
    const { warehouse_code, warehouse_name } = req.body;

    if (!warehouse_code || !warehouse_name) {
      res.status(400).json({ error: 'Warehouse code and name are required' });
      return;
    }

    if (SYSTEM_WAREHOUSE_CODES.has(String(warehouse_code).trim().toUpperCase())) {
      res.status(400).json({ error: `'${warehouse_code}' is a reserved system warehouse code` });
      return;
    }

    const existing = WarehouseModel.getByCode(db, warehouse_code);
    if (existing) {
      res.status(400).json({ error: 'Warehouse code already exists' });
      return;
    }

    const warehouseId = WarehouseModel.create(db, { warehouse_code, warehouse_name, location: req.body.location });

    // Log warehouse creation using activity logger
    logCRUD(ActionType.WAREHOUSE_CREATE, 'Warehouse', warehouseId, `Created warehouse: ${warehouse_name}`, req.user!.id, {
      warehouse_code,
      warehouse_name,
      location: req.body.location
    });
    req.activityLogged = true;

    const newWarehouse = WarehouseModel.getById(db, warehouseId);
    res.status(201).json(newWarehouse);
  } catch (error) {
    logger.error('Create warehouse error:', error);
    res.status(500).json({ error: 'Failed to create warehouse' });
  }
}

function updateWarehouse(req: AuthRequest, res: Response): void {
  try {
    const warehouseId = Number(req.params.id);
    const existing = WarehouseModel.getById(db, warehouseId);

    if (!existing) {
      res.status(404).json({ error: 'Warehouse not found' });
      return;
    }

    const newCode = String(req.body.warehouse_code || existing.warehouse_code);
    // Renaming INTO a reserved system code is blocked even though the
    // seeded rows already hold those codes (they may be inactive).
    if (
      newCode.toUpperCase() !== existing.warehouse_code.toUpperCase() &&
      SYSTEM_WAREHOUSE_CODES.has(newCode.trim().toUpperCase())
    ) {
      res.status(400).json({ error: `'${newCode}' is a reserved system warehouse code` });
      return;
    }

    WarehouseModel.update(db, warehouseId, {
      warehouse_code: newCode,
      warehouse_name: req.body.warehouse_name || existing.warehouse_name,
      location: req.body.location,
      // D25: accept is_active to allow reactivation after bulk deactivate
      ...(req.body.is_active !== undefined && { is_active: req.body.is_active ? 1 : 0 }),
    });

    // Log warehouse update using activity logger
    logCRUD(ActionType.WAREHOUSE_UPDATE, 'Warehouse', warehouseId, `Updated warehouse: ${req.body.warehouse_name || existing.warehouse_name}`, req.user!.id, {
      changes: Object.keys(req.body)
    });
    req.activityLogged = true;

    const updated = WarehouseModel.getById(db, warehouseId);
    res.json(updated);
  } catch (error) {
    logger.error('Update warehouse error:', error);
    res.status(500).json({ error: 'Failed to update warehouse' });
  }
}

function restoreItem(req: AuthRequest, res: Response): void {
  try {
    const itemId = Number(req.params.id);
    const item = ItemModel.getById(itemId, db);

    if (!item) {
      res.status(404).json({ error: 'Item not found' });
      return;
    }

    ItemModel.restore(itemId, db);
    const restoredItem = ItemModel.getById(itemId, db);

    logCRUD(ActionType.ITEM_RESTORE, 'Item', itemId, `Restored item: ${item.item_name}`, req.user!.id, {
      item_code: item.item_code
    });
    req.activityLogged = true;

    res.json({ success: true, data: restoredItem, message: 'Item restored successfully' });
  } catch (error) {
    logger.error('Restore item error:', error);
    res.status(500).json({ error: 'Failed to restore item' });
  }
}

function deleteWarehouse(req: AuthRequest, res: Response): void {
  try {
    const warehouseId = Number(req.params.id);
    const existing = WarehouseModel.getById(db, warehouseId);

    if (!existing) {
      res.status(404).json({ error: 'Warehouse not found' });
      return;
    }

    // Expired-stock plan Phase 1: system warehouses (EXPIRED / DAMAGED,
    // is_system = 1) are permanent infrastructure — the boot task and the
    // write-off flow resolve them by warehouse_code, so deleting one would
    // silently break expiry detection. The DB trigger is the backstop; this
    // check provides the user-facing 400.
    const isSystem = (db.prepare(
      `SELECT is_system FROM warehouses WHERE id = ?`
    ).get(warehouseId) as { is_system?: number } | undefined)?.is_system;
    if (isSystem === 1) {
      res.status(400).json({ error: `Cannot delete system warehouse '${existing.warehouse_code}'` });
      return;
    }

    // FK-delete 400s (reversal-rules Phase 4): many tables reference
    // warehouses(id). Without these checks a hard DELETE surfaces as an
    // opaque 500 FK violation (or, worse, cascades silently).
    const refs: Array<string> = [];
    const count = (sql: string): number =>
      (db.prepare(sql).get(warehouseId) as { c: number }).c;

    const stock = count(
      `SELECT COUNT(*) AS c FROM stock_balances WHERE warehouse_id = ? AND quantity_physical > 0`
    );
    if (stock > 0) refs.push(`${stock} item(s) still in stock`);

    const movements = count(
      `SELECT COUNT(*) AS c FROM stock_movements WHERE warehouse_id = ?`
    );
    if (movements > 0) refs.push(`${movements} stock movement(s)`);

    const batches = count(
      `SELECT COUNT(DISTINCT bsl.batch_id) AS c FROM batch_stock_by_location bsl JOIN locations l ON l.id = bsl.location_id WHERE l.warehouse_id = ? AND bsl.quantity_physical > 0`
    );
    if (batches > 0) refs.push(`${batches} stock batch(es) with remaining units`);

    const purchases = count(
      `SELECT COUNT(*) AS c FROM purchases WHERE warehouse_id = ?`
    );
    if (purchases > 0) refs.push(`${purchases} purchase(s)`);

    const counts = count(
      `SELECT COUNT(*) AS c FROM physical_counts WHERE warehouse_id = ?`
    );
    if (counts > 0) refs.push(`${counts} physical count(s)`);

    const receipts = count(
      `SELECT COUNT(*) AS c FROM goods_receipts WHERE warehouse_id = ?`
    );
    if (receipts > 0) refs.push(`${receipts} goods receipt(s)`);

    const productions = count(
      `SELECT COUNT(*) AS c FROM productions WHERE warehouse_id = ?`
    );
    if (productions > 0) refs.push(`${productions} production(s)`);

    if (refs.length > 0) {
      res.status(400).json({ error: `Cannot delete warehouse with existing references: ${refs.join(', ')}` });
      return;
    }

    WarehouseModel.delete(db, warehouseId);

    logCRUD(ActionType.WAREHOUSE_DELETE, 'Warehouse', warehouseId, `Deleted warehouse: ${existing.warehouse_name}`, req.user!.id, {
      warehouse_code: existing.warehouse_code
    });
    req.activityLogged = true;

    res.json({ success: true, message: 'Warehouse deleted successfully' });
  } catch (error) {
    logger.error('Delete warehouse error:', error);
    res.status(500).json({ error: 'Failed to delete warehouse' });
  }
}

function getStockMovements(req: Request, res: Response): void {
  try {
    const { page, limit } = listPageQuery(req.query);
    const movementType = getQueryParam(req.query.movement_type);
    const sortBy = getQueryParam(req.query.sortBy);
    const sortOrder = getQueryParam(req.query.sortOrder);
    const search = getQueryParam(req.query.search);

    const { rows, total, pageNum, limitNum } = StockMovementModel.getAll({
      movement_type: movementType,
      search,
      sortBy,
      sortOrder,
      page,
      limit
    }, db);

    // Flat envelope matching the customers/suppliers shape the client's
    // `getPaged` helper expects: `data` is the item list and `pagination`
    // is a sibling of `data` (NOT nested inside it).
    res.json({
      success: true,
      data: rows,
      pagination: listPagination(total, pageNum, limitNum)
    });
  } catch (error) {
    logger.error('Get stock movements error:', error);
    res.status(500).json({ error: 'Failed to fetch stock movements' });
  }
}

function getStockMovement(req: Request, res: Response): void {
  try {
    const movement = StockMovementModel.getById(Number(req.params.id), db);
    if (!movement) {
      res.status(404).json({ error: 'Stock movement not found' });
      return;
    }
    res.json(movement);
  } catch (error) {
    logger.error('Get stock movement error:', error);
    res.status(500).json({ error: 'Failed to fetch stock movement' });
  }
}

type StockMovementCreateResult = { id: number; movement_no: string };

function hasRequiredStockMovementFields(body: Record<string, unknown>): boolean {
  const { item_id, warehouse_id, quantity, movement_type } = body;
  return Boolean(item_id && warehouse_id && quantity && movement_type);
}

function assertStockMovementDate(movementDate: unknown): void {
  if (movementDate !== undefined) {
    AccountingService.assertDocumentDateNotFuture(String(movementDate), 'Stock movement');
  }
}

function rejectInsufficientMovementStock(
  itemId: number,
  warehouseId: number,
  quantity: number,
  movementType: string,
  res: Response,
): boolean {
  if (!['OUT', 'TRANSFER', 'ADJUSTMENT'].includes(movementType) || quantity >= 0) return false;
  const currentStock = StockMovementModel.getBalance(itemId, warehouseId, db) as { quantity: number } | undefined;
  const availableQty = currentStock?.quantity || 0;
  if (availableQty >= Math.abs(quantity)) return false;

  res.status(400).json({
    error: 'Insufficient stock',
    details: { available: availableQty, requested: Math.abs(quantity) },
  });
  return true;
}

function recordStockMovementRequest(
  req: AuthRequest,
  movementType: string,
  quantity: number,
): StockMovementCreateResult[] {
  const useBatchConsumption = ['SALE', 'TRANSFER', 'ADJUSTMENT'].includes(movementType) && quantity < 0;
  if (useBatchConsumption) {
    return StockMovementModel.recordBatchMovement(req.body, req.user!.id, db);
  }
  return [StockMovementModel.recordMovement(req.body, req.user!.id, db)];
}

function completeStockMovementCreate(
  req: AuthRequest,
  res: Response,
  itemId: number,
  warehouseId: number,
  movementType: string,
  quantity: number,
  results: StockMovementCreateResult[],
  idempotencyKey: string | null,
): void {
  const item = ItemModel.getById(itemId, db);
  const warehouse = WarehouseModel.getById(db, warehouseId);
  const primaryResult = results[0];
  if (idempotencyKey) {
    claimIdempotencyKey(
      db, STOCK_MOVEMENT_CREATE_SCOPE, idempotencyKey, hashRequestPayload(req.body), primaryResult.id,
    );
  }
  logCRUD(
    ActionType.STOCK_MOVEMENT,
    'StockMovement',
    primaryResult.id,
    `${movementType}: ${quantity} ${item?.unit_of_measure || 'units'} of ${item?.item_name} at ${warehouse?.warehouse_name}${results.length > 1 ? ` (${results.length} batches)` : ''}`,
    req.user!.id,
    {
      item_id: itemId,
      item_code: item?.item_code,
      warehouse_id: warehouseId,
      warehouse_code: warehouse?.warehouse_code,
      movement_type: movementType,
      quantity,
      batch_count: results.length,
    },
  );
  req.activityLogged = true;
  res.status(201).json(StockMovementModel.getById(primaryResult.id, db));
}

function sendStockMovementCreateError(error: unknown, res: Response): void {
  if (error instanceof BusinessRuleError) {
    res.status(error.status).json({ error: error.message });
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes('inside closed accounting period')) {
    res.status(409).json({ error: message });
    return;
  }
  logger.error('Create stock movement error:', error);
  res.status(500).json({ error: 'Failed to create stock movement' });
}

function createStockMovement(req: AuthRequest, res: Response): void {
  try {
    const { item_id, warehouse_id, quantity, movement_type, movement_date } = req.body;
    if (!hasRequiredStockMovementFields(req.body)) {
      res.status(400).json({ error: 'Item, warehouse, quantity, and movement type are required' });
      return;
    }

    // ACCT-008: a write-off or adjustment moves stock and posts GL. A retry
    // must replay, never consume the same units twice.
    const idem = beginRequiredInventoryWrite(req, res, STOCK_MOVEMENT_CREATE_SCOPE);
    if (idem.done) return;

    // A movement date selects a period; it may not silently open a future one (PUR-005)
    assertStockMovementDate(movement_date);
    if (rejectInsufficientMovementStock(item_id, warehouse_id, quantity, movement_type, res)) return;

    const results = recordStockMovementRequest(req, movement_type, quantity);
    completeStockMovementCreate(
      req, res, item_id, warehouse_id, movement_type, quantity, results, idem.key,
    );
  } catch (error) {
    sendStockMovementCreateError(error, res);
  }
}


/**
 * POST /api/inventory/stock-transfers (INV-02)
 * Atomic two-warehouse transfer: FIFO consumption at source, mirrored
 * TRANSFER cost layer at destination, both movements written server-side
 * inside one transaction. Replaces the client's two-call orchestration.
 */
function createStockTransfer(req: AuthRequest, res: Response): void {
  try {
    const { item_id, from_warehouse_id, to_warehouse_id, quantity, remarks } = req.body;

    if (!item_id || !from_warehouse_id || !to_warehouse_id) {
      res.status(400).json({ error: 'Item, source warehouse, and destination warehouse are required' });
      return;
    }
    const qty = Number(quantity);
    if (!Number.isFinite(qty) || qty <= 0) {
      res.status(400).json({ error: 'Quantity must be a positive number' });
      return;
    }

    // ACCT-008: a transfer consumes FIFO stock at the source. A retry must
    // replay, never consume the same units twice.
    const idem = beginRequiredTransferWrite(req, res);
    if (idem.done) return;
    const start = { key: idem.key };
    if (from_warehouse_id === to_warehouse_id) {
      res.status(400).json({ error: 'Source and destination warehouses must differ' });
      return;
    }

    const result = StockMovementModel.recordTransfer(
      { item_id, from_warehouse_id, to_warehouse_id, quantity: qty, remarks: remarks || null },
      req.user!.id,
      db
    );

    if (start.key) claimIdempotencyKey(db, STOCK_TRANSFER_CREATE_SCOPE, start.key, hashRequestPayload(req.body), result.out.id);

    res.status(201).json({
      success: true,
      data: result,
      error: null
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to record transfer';
    const isClientError = /Insufficient stock|sellable stock|must differ|must be positive/i.test(message);
    if (isClientError) {
      res.status(400).json({ error: message });
    } else {
      logger.error('Stock transfer failed:', message);
      res.status(500).json({ error: 'Failed to record transfer' });
    }
  }
}

/**
 * POST /api/inventory/stock-transfers/:movementNo/void
 * Reversal-rules Phase 4: void a stock transfer. Stock-only reversal
 * (transfers have no GL effect): restores the source batch, draws down
 * the mirrored destination batch, and appends a TRANSFER_VOID reversal
 * pair. Refuses when the transferred units were already consumed from
 * the destination.
 */
function voidStockTransfer(req: AuthRequest, res: Response): void {
  try {
    const movementNo = getRouteParam(req.params.movementNo as string | string[]);
    if (!movementNo) {
      res.status(400).json({ error: 'Transfer movement number is required' });
      return;
    }

    const result = StockMovementModel.voidTransfer(
      { outMovementNo: movementNo },
      req.user!.id,
      db
    );

    res.json({
      success: true,
      message: `Transfer ${movementNo} voided`,
      data: result,
      error: null
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to void transfer';
    const isClientError = /not found|already voided|cannot void|missing|consumed/i.test(message);
    if (isClientError) {
      res.status(400).json({ error: message });
    } else {
      logger.error('Stock transfer void failed:', message);
      res.status(500).json({ error: 'Failed to void transfer' });
    }
  }
}

function getStockSummary(req: Request, res: Response): void {
  try {
    const summary = StockMovementModel.getStockSummary(db);
    res.json(summary);
  } catch (error) {
    logger.error('Get stock summary error:', error);
    res.status(500).json({ error: 'Failed to fetch stock summary' });
  }
}

function getItemLedger(req: Request, res: Response): void {
  try {
    const itemId = Number(req.params.itemId);
    const warehouseIdParam = getQueryParam(req.query.warehouse_id);
    const warehouseId = warehouseIdParam ? Number(warehouseIdParam) : null;

    const ledger = StockMovementModel.getItemLedger(itemId, warehouseId, db);
    res.json(ledger);
  } catch (error) {
    logger.error('Get item ledger error:', error);
    res.status(500).json({ error: 'Failed to fetch item ledger' });
  }
}

function getStockBalances(req: Request, res: Response): void {
  try {
    const { page, limit } = listPageQuery(req.query);
    const search = getQueryParam(req.query.search);
    const warehouseCode = getQueryParam(req.query.warehouse_code);
    const sortBy = getQueryParam(req.query.sortBy);
    const sortOrder = getQueryParam(req.query.sortOrder);

    const { rows, total, pageNum, limitNum } = StockMovementModel.getStockBalances({
      search: search || undefined,
      warehouse_code: warehouseCode || undefined,
      sortBy: sortBy || undefined,
      sortOrder: sortOrder || undefined,
      page,
      limit
    }, db);

    res.json({
      success: true,
      data: rows,
      pagination: listPagination(total, pageNum, limitNum)
    });
  } catch (error) {
    logger.error('Get stock balances error:', error);
    res.status(500).json({ error: 'Failed to fetch stock balances' });
  }
}

function getPhysicalCounts(req: Request, res: Response): void {
  try {
    const { rows, total, pageNum, limitNum } = PhysicalCountModel.getAll(listRequestQuery(req.query), db);

    res.json({
      success: true,
      data: rows,
      pagination: listPagination(total, pageNum, limitNum)
    });
  } catch (error) {
    logger.error('Get physical counts error:', error);
    res.status(500).json({ error: 'Failed to fetch physical counts' });
  }
}

function getPhysicalCount(req: Request, res: Response): void {
  try {
    const count = PhysicalCountModel.getById(Number(req.params.id), db);

    if (!count) {
      res.status(404).json({ error: 'Physical count not found' });
      return;
    }

    const items = PhysicalCountModel.getItems(count.id, db);

    res.json({
      ...count,
      items
    });
  } catch (error) {
    logger.error('Get physical count error:', error);
    res.status(500).json({ error: 'Failed to fetch physical count' });
  }
}

function createPhysicalCount(req: AuthRequest, res: Response): void {
  try {
    const { warehouse_id, count_date, notes } = req.body;

    if (!warehouse_id) {
      res.status(400).json({ error: 'Warehouse is required' });
      return;
    }

    const warehouse = WarehouseModel.getById(db, warehouse_id);
    if (!warehouse) {
      res.status(400).json({ error: 'Warehouse not found' });
      return;
    }

    const countId = PhysicalCountModel.create({ warehouse_id, count_date, notes }, req.user!.id, db);

    logCRUD(ActionType.ITEM_CREATE, 'PhysicalCount', countId, `Created physical count for ${warehouse.warehouse_name}`, req.user!.id, {
      warehouse_id,
      warehouse_name: warehouse.warehouse_name
    });
    req.activityLogged = true;

    const newCount = PhysicalCountModel.getById(countId, db);
    res.status(201).json(newCount);
  } catch (error) {
    logger.error('Create physical count error:', error);
    res.status(500).json({ error: 'Failed to create physical count' });
  }
}

function recordPhysicalCountItem(req: AuthRequest, res: Response): void {
  try {
    const countId = Number(req.params.id);
    const { item_id, counted_quantity, notes } = req.body;

    if (item_id === undefined || counted_quantity === undefined) {
      res.status(400).json({ error: 'Item ID and counted quantity are required' });
      return;
    }

    PhysicalCountModel.recordCount(countId, item_id, counted_quantity, req.user!.id, notes || null, db);

    const item = PhysicalCountModel.getItems(countId, db).find(i => i.item_id === item_id);
    res.json(item);
  } catch (error: unknown) {
    logger.error('Record physical count item error:', error);
    res.status(500).json({ error: errorMessage(error) || 'Failed to record count' });
  }
}

function completePhysicalCount(req: AuthRequest, res: Response): void {
  try {
    const countId = Number(req.params.id);
    PhysicalCountModel.completeCount(countId, req.user!.id, db);

    logCRUD(ActionType.ITEM_UPDATE, 'PhysicalCount', countId, `Completed physical count`, req.user!.id);
    req.activityLogged = true;

    const count = PhysicalCountModel.getById(countId, db);
    res.json(count);
  } catch (error: unknown) {
    logger.error('Complete physical count error:', error);
    res.status(500).json({ error: errorMessage(error) || 'Failed to complete count' });
  }
}

function cancelPhysicalCount(req: AuthRequest, res: Response): void {
  try {
    const countId = Number(req.params.id);
    PhysicalCountModel.cancelCount(countId, req.user!.id, db);

    logCRUD(ActionType.ITEM_UPDATE, 'PhysicalCount', countId, `Cancelled physical count`, req.user!.id);
    req.activityLogged = true;

    const count = PhysicalCountModel.getById(countId, db);
    res.json(count);
  } catch (error: unknown) {
    logger.error('Cancel physical count error:', error);
    res.status(500).json({ error: errorMessage(error) || 'Failed to cancel count' });
  }
}

/**
 * Reversal-rules Phase 4: correct a COMPLETED physical count
 * (POST /physical-counts/:id/correct). POSTED counts are immutable —
 * corrections reverse the original adjustment (stock + GL) and re-apply
 * the recounted quantities in one transaction.
 */
type PhysicalCountCorrectionInput = {
  item_id: number;
  counted_quantity: number;
};

function parsePhysicalCountCorrections(value: unknown): PhysicalCountCorrectionInput[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const corrections: PhysicalCountCorrectionInput[] = [];
  for (const correction of value) {
    if (
      typeof correction !== 'object' || correction === null ||
      !('item_id' in correction) || !('counted_quantity' in correction) ||
      typeof correction.item_id !== 'number' || !Number.isSafeInteger(correction.item_id) || correction.item_id <= 0 ||
      typeof correction.counted_quantity !== 'number' || !Number.isFinite(correction.counted_quantity) || correction.counted_quantity < 0
    ) return null;
    corrections.push({ item_id: correction.item_id, counted_quantity: correction.counted_quantity });
  }
  return corrections;
}

function respondToPhysicalCountCorrectionError(error: unknown, res: Response): void {
  const message = errorMessage(error) || String(error);
  if (error instanceof BusinessRuleError) {
    res.status(error.status).json({ error: message });
    return;
  }
  const clientErrorMarkers = [
    'not found',
    'Only Completed',
    'already been corrected',
    'Cannot correct',
    'required',
    'snapshot row',
    'Duplicate count correction item',
  ];
  if (clientErrorMarkers.some((marker) => message.includes(marker))) {
    res.status(400).json({ error: message });
    return;
  }
  logger.error('Correct physical count error:', error);
  res.status(500).json({ error: message || 'Failed to correct count' });
}

function correctPhysicalCount(req: AuthRequest, res: Response): void {
  try {
    const countId = Number(req.params.id);
    const rawCorrections: unknown = req.body?.corrections;
    if (!Array.isArray(rawCorrections) || rawCorrections.length === 0) {
      res.status(400).json({ error: 'corrections array with item_id and counted_quantity is required' });
      return;
    }
    const corrections = parsePhysicalCountCorrections(rawCorrections);
    if (!corrections) {
      res.status(400).json({ error: 'Each correction needs numeric item_id and counted_quantity' });
      return;
    }

    PhysicalCountModel.correctCount({ countId, corrections }, req.user!.id, db);

    logCRUD(ActionType.ITEM_UPDATE, 'PhysicalCount', countId, `Corrected physical count (${corrections.length} item(s) recounted)`, req.user!.id);
    req.activityLogged = true;

    const count = PhysicalCountModel.getById(countId, db);
    res.json(count);
  } catch (error: unknown) {
    respondToPhysicalCountCorrectionError(error, res);
  }
}

function deletePhysicalCount(req: AuthRequest, res: Response): void {
  try {
    const countId = Number(req.params.id);
    PhysicalCountModel.deleteCount(countId, db);

    logCRUD(ActionType.ITEM_DELETE, 'PhysicalCount', countId, `Deleted physical count`, req.user!.id);
    req.activityLogged = true;

    res.json({ success: true, message: 'Physical count deleted' });
  } catch (error: unknown) {
    logger.error('Delete physical count error:', error);
    res.status(500).json({ error: errorMessage(error) || 'Failed to delete count' });
  }
}

// Expired-stock plan Phase 3: POST /inventory/expired/write-off
// WO-002: POST /inventory/damaged/write-off
// Body: { batchIds: number[], reason: string (1-500 chars), glAccount: '7201'..'7204' }
// Per batch (one transaction each): auto-transfers to the EXPIRED/DAMAGED
// warehouse when needed (shared transfer path), records a WRITE_OFF movement,
// and posts Dr <loss 7201-7204> / Cr inventory_asset (1200) at batch cost.
const WRITE_OFF_LOSS_ACCOUNTS = new Set(['7201', '7202', '7203', '7204']);

function writeOffRequestedBatches(batchIds: number[], userId: number, target: { warehouseId: number; disposition: 'expired' | 'damaged'; reason: string; accountCode: string }) {
  const results: Array<{
    batchId: number; batchNo?: string; movementNo?: string; journalEntryId?: number | null;
    transferred?: boolean; qty?: number; value?: number; error?: string;
  }> = [];
  let succeeded = 0;
  for (const batchId of batchIds as number[]) {
    try {
      const r = StockMovementModel.writeOffBatch(
        {
          batchId,
          targetWarehouseId: target.warehouseId,
          disposition: target.disposition,
          reason: target.reason,
          lossAccountCode: target.accountCode,
        },
        userId,
        db
      );
      results.push({ batchId, batchNo: undefined, movementNo: r.movementNo, journalEntryId: r.journalEntryId, transferred: r.transferred, qty: r.qty, value: r.value });
      succeeded++;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      results.push({ batchId, error: message });
      logger.warn(`Write-off failed for batch ${batchId}: ${message}`);
    }
  }

  return { results, succeeded };
}

function runWriteOff(
  req: AuthRequest,
  res: Response,
  disposition: 'expired' | 'damaged',
): void {
  const systemWarehouseCode = disposition === 'damaged' ? 'DAMAGED' : 'EXPIRED';
  try {
    const { batchIds, reason, glAccount } = req.body as {
      batchIds?: unknown;
      reason?: unknown;
      glAccount?: unknown;
    };

    // --- Validation (plan 3.2) ---
    if (!Array.isArray(batchIds) || batchIds.length === 0 ||
        !batchIds.every(id => Number.isInteger(id) && id > 0)) {
      res.status(400).json({ error: 'batchIds must be a non-empty array of positive integers' });
      return;
    }
    if (batchIds.length > 200) {
      res.status(400).json({ error: 'batchIds limited to 200 per request' });
      return;
    }
    const reasonText = typeof reason === 'string' ? reason.trim() : '';
    if (reasonText.length === 0 || reasonText.length > 500) {
      res.status(400).json({ error: 'reason is required (1-500 characters)' });
      return;
    }
    const accountCode = typeof glAccount === 'string' ? glAccount.trim() : '';
    if (!WRITE_OFF_LOSS_ACCOUNTS.has(accountCode)) {
      res.status(400).json({ error: 'glAccount must be one of 7200, 7201, 7202, 7203, 7204' });
      return;
    }
    // Enforce the 7200 hierarchy (plan 3.2): the account must exist AND be
    // 7200 itself or a child of 7200 — not merely exist.
    const account = db.prepare(`
      SELECT c.id, c.code FROM chart_of_accounts c
      WHERE c.code = ? AND c.type = 'expense'
        AND (c.code = '7200' OR c.parent_id = (SELECT id FROM chart_of_accounts WHERE code = '7200'))
    `).get(accountCode) as { id: number; code: string } | undefined;
    if (!account) {
      res.status(400).json({ error: `glAccount ${accountCode} is not a valid loss account under 7200` });
      return;
    }

    const dispositionWarehouse = db.prepare(
      `SELECT id FROM warehouses WHERE warehouse_code = ? AND is_active = 1`
    ).get(systemWarehouseCode) as { id: number } | undefined;
    if (!dispositionWarehouse) {
      res.status(500).json({ error: `System warehouse '${systemWarehouseCode}' is missing — run migrations` });
      return;
    }

    const { results, succeeded } = writeOffRequestedBatches(batchIds, req.user!.id, { warehouseId: dispositionWarehouse.id, disposition, reason: reasonText, accountCode: account.code });

    if (succeeded === 0) {
      res.status(400).json({ error: 'No batches were written off', data: results });
      return;
    }

    logCRUD(ActionType.STOCK_WRITE_OFF, 'StockBatch', 0,
      `Write-off of ${succeeded} ${disposition} batch(es): ${reasonText}`, req.user!.id,
      { batchIds: batchIds, glAccount: account.code, disposition });
    req.activityLogged = true;

    res.json({
      success: true,
      message: `${succeeded} of ${batchIds.length} batch(es) written off`,
      data: results,
      error: null
    });
  } catch (error) {
    logger.error('Write-off endpoint error:', error);
    res.status(500).json({ error: 'Failed to write off batches' });
  }
}

function writeOffExpiredBatches(req: AuthRequest, res: Response): void {
  runWriteOff(req, res, 'expired');
}

// WO-002: a damaged batch (or any batch, really) with NO expiry date could not
// be written off — the expired path rejects `expiry_date IS NULL` as "not
// expired", and the damage-transfer route has no GL effect, so damaged stock
// was stuck on the books as inventory forever. Same flow, DAMAGED warehouse.
function writeOffDamagedBatches(req: AuthRequest, res: Response): void {
  runWriteOff(req, res, 'damaged');
}

// Damage transfer: POST /inventory/damaged/transfer
// Body: { batchId: number, remarks?: string }
// Moves a batch to the DAMAGED warehouse (no GL impact).
function damageTransferBatch(req: AuthRequest, res: Response): void {
  try {
    const { batchId, remarks } = req.body as {
      batchId?: unknown;
      remarks?: unknown;
    };
    if (!Number.isInteger(batchId) || (batchId as number) <= 0) {
      res.status(400).json({ error: 'batchId must be a positive integer' });
      return;
    }
    const damagedWarehouse = db.prepare(
      `SELECT id FROM warehouses WHERE warehouse_code = 'DAMAGED' AND is_active = 1`
    ).get() as { id: number } | undefined;
    if (!damagedWarehouse) {
      res.status(500).json({ error: "System warehouse 'DAMAGED' is missing — run migrations" });
      return;
    }

    const r = StockMovementModel.recordDamageTransfer(
      { batchId: batchId as number, toWarehouseId: damagedWarehouse.id, remarks: typeof remarks === 'string' ? remarks.trim() : null },
      req.user!.id,
      db
    );

      logCRUD(ActionType.STOCK_WRITE_OFF, 'StockBatch', batchId as number,
        `Damage transfer to DAMAGED warehouse: ${r.mirrorBatchId}`, req.user!.id);
    req.activityLogged = true;

    res.json({ success: true, message: 'Batch transferred to DAMAGED warehouse', data: r });
  } catch (error) {
    logger.error('Damage transfer endpoint error:', error);
    res.status(500).json({ error: 'Failed to transfer batch to DAMAGED warehouse' });
  }
}

export default {
  getItems,
  getItem,
  createItem,
  updateItem,
  deleteItem, restoreItem,
  getCategories,
  getLowStock,
  getUnitsOfMeasure,
  getWarehouses,
  getWarehouse,
  getLocations,
  createWarehouse,
  updateWarehouse,
  deleteWarehouse,
  getStockMovements,
  getStockMovement,
  createStockMovement,
  createStockTransfer,
  voidStockTransfer,
  getStockSummary,
  getItemLedger,
  getStockBalances,
  getPhysicalCounts,
  getPhysicalCount,
  createPhysicalCount,
  recordPhysicalCountItem,
  completePhysicalCount,
  cancelPhysicalCount,
  correctPhysicalCount,
  deletePhysicalCount,
  getBatchReconciliation,
  correctBatchReconciliation,
  updateBatchStatus,
  writeOffExpiredBatches,
  writeOffDamagedBatches,
  damageTransferBatch,
  createReservation,
  releaseReservation,
  getReservations
};

// ============================================
// Batch Location & Reconciliation (new)
// ============================================

export function getBatchReconciliation(req: AuthRequest, res: Response): Response | void {
  try {
        const { item_id, warehouse_id } = req.query as { item_id?: string; warehouse_id?: string };

    let where = 'WHERE 1=1';
    const params: SqlParam[] = [];

    if (item_id) {
      where += ' AND sb.item_id = ?';
      params.push(item_id);
    }
    if (warehouse_id) {
      where += ' AND l.warehouse_id = ?';
      params.push(warehouse_id);
    }

    const drifts = db.prepare(`
      SELECT sb.id as batch_id, sb.batch_no, sb.item_id, i.item_code, i.item_name,
             l.warehouse_id, w.warehouse_code, l.id as location_id, l.location_code,
             sb.quantity_remaining as master_qty,
             bsl.quantity_physical, bsl.quantity_reserved, bsl.quantity_available,
             bsl.status_override,
             (sb.quantity_remaining - bsl.quantity_physical) as drift
      FROM stock_batches sb
      JOIN items i ON sb.item_id = i.id
      JOIN batch_stock_by_location bsl ON sb.id = bsl.batch_id
      JOIN locations l ON bsl.location_id = l.id
      JOIN warehouses w ON l.warehouse_id = w.id
      ${where}
      AND ABS(sb.quantity_remaining - bsl.quantity_physical) > 0.001
      ORDER BY sb.id ASC
    `).all(...params);

    // Bare array: the client's getRawList parses a top-level JSON list.
    return res.json(drifts);
  } catch (error: unknown) {
    logger.error('[BatchReconciliation] get failed:', error);
    return res.status(500).json({ error: errorMessage(error) });
  }
}

/** Inputs the correction needs after validation. `error` is set instead of
 *  throwing, so the caller can answer the exact status the guard picked. */
type BatchReconcileInput = {
  batch_id: number;
  location_id: number;
  newQty: number;
  reasonText: string;
  requestedAccount: string;
  oldQty: number;
  diff: number;
  unitCost: number;
  value: number;
  lossTextCode: string;
  warehouseId: number;
  itemId: number;
  originalLimit: number;
  movementDate: string;
  userId: number;
};

type BatchReconcileParse =
  | { ok: true; input: BatchReconcileInput }
  | { ok: false; status: number; message: string };

/** The 7200 loss-account check shared by validation and the write-off route.
 *  Returns an error message, or null when the account is acceptable. */
function lossAccountError(requestedAccount: string): string | null {
  if (requestedAccount.length === 0) return null;
  const account = db.prepare(`
    SELECT c.id, c.code FROM chart_of_accounts c
    WHERE c.code = ? AND c.type = 'expense'
      AND (c.code = '7200' OR c.parent_id = (SELECT id FROM chart_of_accounts WHERE code = '7200'))
  `).get(requestedAccount) as { id: number; code: string } | undefined;
  return account ? null : `gl_account ${requestedAccount} is not a valid loss account under 7200`;
}

/** Resolve the loss text_code for the posting: the caller's 7200-child when it
 *  names one, else the write-off family parent. */
function resolveLossTextCode(requestedAccount: string): string {
  if (requestedAccount.length === 0) return 'inventory_shrinkage';
  const acct = db.prepare('SELECT text_code FROM chart_of_accounts WHERE code = ?').get(requestedAccount) as { text_code: string | null } | undefined;
  return acct?.text_code ?? 'inventory_shrinkage';
}

/** Load the location, the batch, and the bin row, and enforce that they agree.
 *  Every guard here is a read-only rejection; no write happens before it. */
function loadBatchReconcileTargets(batch_id: number, location_id: number, newQty: number):
  | { ok: true; warehouseId: number; itemId: number; oldQty: number; originalLimit: number }
  | { ok: false; status: number; message: string } {
  const locRow = db.prepare(`SELECT warehouse_id FROM locations WHERE id = ?`).get(location_id) as { warehouse_id: number } | undefined;
  if (!locRow) {
    return { ok: false, status: 404, message: 'Location not found' };
  }

  const batch = db.prepare(`SELECT item_id FROM stock_batches WHERE id = ?`).get(batch_id) as { item_id: number } | undefined;
  if (!batch) {
    return { ok: false, status: 404, message: 'Batch not found' };
  }


  // Re-implement with proper old value capture
  const oldRow = db.prepare(`
    SELECT quantity_physical FROM batch_stock_by_location WHERE batch_id = ? AND location_id = ?
  `).get(batch_id, location_id) as { quantity_physical: number } | undefined;
  // S-4 review: a correction adjusts an existing bin row. If none exists the
  // UPDATE would match zero rows and the batch would not move, while the old
  // code still pushed `newQty - 0` into stock_balances (phantom stock).
  // Reject instead of inventing a row.
  if (!oldRow) {
    return { ok: false, status: 404, message: 'No stock at this batch and location' };
  }

  // Reconciliation brings the batch down to the physical count. It can never
  // make the batch hold more than it was created with
  // (stock_batches CHECK quantity_remaining <= quantity_original), so reject
  // a count above the original here instead of letting SQLite throw a 500.
  // Compare at the persisted precision (DECIMAL(15,3)), not with a fixed
  // slack. A `+ 0.0005` tolerance is wider than the smallest value REAL can
  // tell apart (qtyEpsilon(3) = 0.001), so 5.0001..5.0005 passed this guard
  // and then tripped the CHECK as an HTTP 500. Ceil the REQUEST to the
  // persisted precision so any value the CHECK would reject is rejected here
  // (roundQty would round 5.0001 back down to 5 and let it through).
  const originalQty = db.prepare('SELECT quantity_original FROM stock_batches WHERE id = ?').get(batch_id) as { quantity_original: number };
  const originalLimit = roundQty(originalQty.quantity_original);
  if (ceilQty(newQty) > originalLimit) {
    return {
      ok: false,
      status: 400,
      message: `new_quantity_physical (${newQty}) exceeds the batch quantity_original (${originalLimit})`
    };
  }

  return { ok: true, warehouseId: locRow.warehouse_id, itemId: batch.item_id, oldQty: oldRow.quantity_physical, originalLimit };
}

/** The batch's own unit cost, the same source the write-off flow uses. */
function batchUnitCost(batch_id: number): number {
  const row = db.prepare('SELECT unit_cost FROM stock_batches WHERE id = ?').get(batch_id) as { unit_cost: number | null };
  return Number(row.unit_cost ?? 0);
}

/** Validate the request and load every row the correction needs.
 *  Pure reads + policy checks; no writes. Split out of the controller so the
 *  HTTP handler stays thin (fallow complexity gate, PR #52). */
function parseBatchReconcileRequest(
  body: { batch_id?: number; location_id?: number; new_quantity_physical?: number; reason?: unknown; gl_account?: unknown },
  userId: number
): BatchReconcileParse {
  const { batch_id, location_id, new_quantity_physical, reason, gl_account } = body;

  if (!batch_id || location_id === undefined || new_quantity_physical === undefined) {
    return { ok: false, status: 400, message: 'batch_id, location_id, and new_quantity_physical are required' };
  }

  // Gull's product rule: a real count change must state WHY (loss, damage, or
  // another reason). The real delta follows the existing inventory write-off
  // loss accounting; the mirror-only stale repair never becomes a loss.
  const reasonText = typeof reason === 'string' ? reason.trim() : '';
  if (reasonText.length === 0 || reasonText.length > 500) {
    return { ok: false, status: 400, message: 'reason is required (1-500 characters)' };
  }
  // Same account set and 7200 hierarchy check as the write-off route, so the
  // reconciliation reuses the existing mapping instead of inventing one.
  const requestedAccount = typeof gl_account === 'string' ? gl_account.trim() : '';
  const accountError = lossAccountError(requestedAccount);
  if (accountError) {
    return { ok: false, status: 400, message: accountError };
  }

  const newQty = parseFloat(String(new_quantity_physical));
  if (!Number.isFinite(newQty) || newQty < 0) {
    return { ok: false, status: 400, message: 'new_quantity_physical must be a non-negative number' };
  }

  const targets = loadBatchReconcileTargets(batch_id, location_id, newQty);
  if (!targets.ok) {
    return targets;
  }
  const { warehouseId, itemId, oldQty, originalLimit } = targets;
  const diff = newQty - oldQty;

  // Money for the REAL delta only, at the batch's own unit cost (the same
  // source the write-off flow uses). Value is rounded to currency precision.
  // An overage is money too: the higher inventory asset needs a balancing
  // entry, exactly as the ADJUSTMENT posting in StockMovementModel does.
  const unitCost = batchUnitCost(batch_id);
  const value = roundCurrency(Math.abs(diff) * unitCost);
  const movementDate = new Date().toISOString().split('T')[0];

  return {
    ok: true,
    input: {
      batch_id,
      location_id,
      newQty,
      reasonText,
      requestedAccount,
      oldQty,
      diff,
      unitCost,
      value,
      lossTextCode: resolveLossTextCode(requestedAccount),
      warehouseId,
      itemId,
      originalLimit,
      movementDate,
      userId
    }
  };
}

/** Apply every write for the correction in one transaction. Returns the
 *  journal entry id when the delta posted a loss, else null. */
function applyBatchReconcileTransaction(input: BatchReconcileInput): number | null {
  const {
    batch_id, location_id, newQty, reasonText, oldQty, diff, unitCost, value,
    lossTextCode, warehouseId, itemId, originalLimit, movementDate, userId
  } = input;

  return db.transaction(() => {
      db.prepare(`
        UPDATE batch_stock_by_location
        SET quantity_physical = ?, quantity_available = MAX(0, ? - quantity_reserved), updated_at = CURRENT_TIMESTAMP
        WHERE batch_id = ? AND location_id = ?
      `).run(newQty, newQty, batch_id, location_id);

      const totalPhysical = db.prepare(`
        SELECT COALESCE(SUM(quantity_physical), 0) as total
        FROM batch_stock_by_location
        WHERE batch_id = ?
      `).get(batch_id) as { total: number };

      // PR #52 review: the per-bin guard above proves only that THIS bin fits
      // inside the original. The batch master is set from the SUM of every
      // bin, so a batch split 5 + 5 with original 10 lets one bin go to 10 and
      // the sum 15 trips CHECK(quantity_remaining <= quantity_original) as an
      // HTTP 500. Check the sum that was actually written, inside the same
      // transaction, so a rejected sum rolls the bin update back.
      if (ceilQty(totalPhysical.total) > originalLimit) {
        throw new BatchReconcileExceedsOriginalError(newQty, originalLimit, ceilQty(totalPhysical.total));
      }

      db.prepare(`UPDATE stock_batches SET quantity_remaining = ? WHERE id = ?`).run(totalPhysical.total, batch_id);

      reseatBatchMirrors(itemId, warehouseId);

      const movementNo = StockMovementModel.generateMovementNo(db);
      // The movement records the REAL batch delta (diff) and the operator's
      // reason. The stale-mirror reseat above writes no movement, so the -40
      // style repair can never become part of this quantity.
      const remarks = `[BATCH_RECONCILIATION] reason=${reasonText} batch=${batch_id} ${oldQty} -> ${newQty}`;
      const movementInfo = db.prepare(`
        INSERT INTO stock_movements (
          movement_no, item_id, warehouse_id, movement_type,
          quantity, unit_cost, reference_doctype, reference_docno,
          remarks, movement_date, created_by, batch_id
        ) VALUES (?, ?, ?, 'ADJUSTMENT', ?, ?, 'BATCH_RECONCILIATION', ?, ?, ?, ?, ?)
      `).run(
        movementNo,
        itemId,
        warehouseId,
        diff,
        // unit_cost comes from the batch itself, matching the write-off flow.
        unitCost,
        `RECON-${batch_id}`,
        remarks,
        movementDate,
        userId,
        batch_id
      );

      return postBatchReconcileLoss({
        diff, value, unitCost, lossTextCode, movementId: Number(movementInfo.lastInsertRowid),
        batch_id, movementDate, reasonText, userId
      });
  })();
}

/** Set the item/warehouse stock mirrors from the batch truth, not from the
 *  correction delta.
 *
 *  S-4 (issue #15) + PR #40 follow-up: stock_balances.quantity is the
 *  item/warehouse mirror that every other stock write maintains. Every item is
 *  batch-tracked, so the batch truth IS the on-hand quantity: set the mirror to
 *  the sum of the batch rows of this item+warehouse instead of moving it by the
 *  correction delta. A delta update kept a stale residual (50 stayed 46) and
 *  made a drifted-low mirror drive quantity below zero, which the
 *  CHECK(quantity >= 0) rejected as a 500 on a legitimate correction. */
function reseatBatchMirrors(itemId: number, warehouseId: number): void {
  const batchTotal = db.prepare(`
    SELECT COALESCE(SUM(bsl.quantity_physical), 0) AS total
    FROM batch_stock_by_location bsl
    JOIN locations l ON l.id = bsl.location_id
    JOIN stock_batches sb ON sb.id = bsl.batch_id
    WHERE sb.item_id = ? AND l.warehouse_id = ?
  `).get(itemId, warehouseId) as { total: number };
  db.prepare(`
    INSERT INTO stock_balances (item_id, warehouse_id, quantity_physical, last_updated)
    VALUES (?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(item_id, warehouse_id) DO UPDATE SET
      quantity_physical = excluded.quantity_physical, last_updated = CURRENT_TIMESTAMP
  `).run(itemId, warehouseId, batchTotal.total);
  StockMovementModel.syncStockBalancesExtension(itemId, warehouseId, db);
  StockMovementModel.refreshItemStockMirror(itemId, db);
}

/** Post the journal for the real delta and flag the movement as posted.
 *
 *  Same account pairs as the ADJUSTMENT posting in StockMovementModel: a
 *  REMOVAL posts Dr <loss 7200-family> / Cr inventory_asset at batch cost
 *  (as the write-off route does); an OVERAGE posts Dr inventory_asset /
 *  Cr inventory_correction, so a found quantity cannot raise the asset with
 *  no balancing entry. A zero diff or zero value posts nothing. */
function postBatchReconcileLoss(args: {
  diff: number; value: number; unitCost: number; lossTextCode: string; movementId: number;
  batch_id: number; movementDate: string; reasonText: string; userId: number;
}): number | null {
  const { diff, value, unitCost, lossTextCode, movementId, batch_id, movementDate, reasonText, userId } = args;
  if (diff === 0 || value <= 0) return null;

  // Same account pair as the ADJUSTMENT posting in StockMovementModel: a
  // removal is a loss, an overage raises the asset against inventory_correction.
  const removal = diff < 0;
  const journalEntryId = AccountingService.postLegacyStockEntry(db, {
    referenceType: 'BATCH_RECONCILIATION',
    referenceId: movementId,
    entryDate: movementDate,
    description:
      `${removal ? 'Stock removal' : 'Stock addition'}: ${Math.abs(diff)} units @ ${unitCost} ` +
      `(batch reconciliation ${batch_id}) — ${reasonText}`,
    debitTextCode: removal ? lossTextCode : 'inventory_asset',
    creditTextCode: removal ? 'inventory_asset' : 'inventory_correction',
    amount: value,
    createdBy: userId
  });
  db.prepare(`
    UPDATE stock_movements
    SET financial_value = ?, financial_posted = TRUE, journal_entry_id = ?
    WHERE id = ?
  `).run(value, journalEntryId, movementId);
  return journalEntryId;
}

export function correctBatchReconciliation(req: AuthRequest, res: Response): Response | void {
  try {
    const parsed = parseBatchReconcileRequest(
      req.body as { batch_id?: number; location_id?: number; new_quantity_physical?: number; reason?: unknown; gl_account?: unknown },
      req.user!.id
    );
    if (!parsed.ok) {
      return res.status(parsed.status).json({ error: parsed.message });
    }
    const { input } = parsed;

    const journalEntryId = applyBatchReconcileTransaction(input);

    return res.json({
      success: true,
      batch_id: input.batch_id,
      location_id: input.location_id,
      old_quantity: input.oldQty,
      new_quantity: input.newQty,
      diff: input.diff,
      reason: input.reasonText,
      gl_amount: input.value,
      journal_entry_id: journalEntryId
    });
  } catch (error: unknown) {
    // The summed guard runs inside the transaction, so the throw rolls back
    // every write. Translate it to a clear 4xx rather than a generic 500.
    if (error instanceof BatchReconcileExceedsOriginalError) {
      return res.status(400).json({ error: error.message });
    }
    logger.error('[BatchReconciliation] correct failed:', error);
    return res.status(500).json({ error: errorMessage(error) });
  }
}

/** Thrown inside the correction transaction when the summed bins overflow the
 *  batch original, so the caller can answer 400 after the rollback. */
class BatchReconcileExceedsOriginalError extends Error {
  constructor(requested: number, original: number, total: number) {
    super(
      `new_quantity_physical (${requested}) would make the total across all bins (${total}) ` +
        `exceed the batch quantity_original (${original})`
    );
    this.name = 'BatchReconcileExceedsOriginalError';
  }
}

export function updateBatchStatus(req: AuthRequest, res: Response): Response | void {
  try {
        const { id } = req.params;
    const body = req.body as { location_id?: number; status_override?: string };
    const statusOverride = body.status_override as string;

    const batchId = parseInt(id as string, 10);
    const locationId = Number(body.location_id);
    if (!locationId || !statusOverride) {
      return res.status(400).json({ error: 'location_id and status_override are required' });
    }

    if (!['ACTIVE', 'BLOCKED', 'QUARANTINED', 'DAMAGED', 'REJECTED'].includes(statusOverride)) {
      return res.status(400).json({ error: 'Invalid status_override' });
    }

    db.prepare(`
      UPDATE batch_stock_by_location
      SET status_override = ?
      WHERE batch_id = ? AND location_id = ?
    `).run(statusOverride, batchId, locationId);

    return res.json({ success: true, batch_id: batchId, location_id: locationId, status_override: statusOverride });
  } catch (error: unknown) {
    logger.error('[BatchStatus] update failed:', error);
    return res.status(500).json({ error: errorMessage(error) });
  }
}

export function createReservation(req: AuthRequest, res: Response): Response | void {
  try {
        const { item_id, warehouse_id, location_id, batch_id, quantity_reserved, reference_doctype, reference_docno, reference_line_id, bins } =
      req.body as Parameters<typeof StockReservationModel.create>[0];
    const userId = req.user!.id;

    const reservation = StockReservationModel.create(
      { item_id, warehouse_id, location_id, batch_id, quantity_reserved, reference_doctype, reference_docno, reference_line_id, bins },
      db
    );


    return res.status(201).json(reservation);
  } catch (error: unknown) {
    logger.error('[Reservation] create failed:', error);
    return handleBusinessError(res, error, 'Create reservation', 'Failed to create reservation');
  }
}

export function releaseReservation(req: AuthRequest, res: Response): Response | void {
  try {
        const { id } = req.params;
    const reservationId = parseInt(id as string, 10);

    const reservation = StockReservationModel.getById(reservationId, db);
    if (!reservation) {
      return res.status(404).json({ error: 'Reservation not found' });
    }

    const released = StockReservationModel.release(
      { reference_doctype: reservation.reference_doctype, reference_docno: reservation.reference_docno, reference_line_id: reservation.reference_line_id },
      db
    );

    if (!released) {
      return res.status(400).json({ error: 'Reservation is not active' });
    }


    return res.json(released);
  } catch (error: unknown) {
    logger.error('[Reservation] release failed:', error);
    return handleBusinessError(res, error, 'Release reservation', 'Failed to release reservation');
  }
}

export function getReservations(req: AuthRequest, res: Response): Response | void {
  try {
        const { doctype, docno } = req.query as { doctype?: string; docno?: string };

    let reservations: StockReservation[];
    if (doctype && docno) {
      reservations = StockReservationModel.getByReference(doctype, docno, db);
    } else {
      reservations = StockReservationModel.getAll(db);
    }

    // Bare array: the client's getRawList parses a top-level JSON list.
    return res.json(reservations);
  } catch (error: unknown) {
    logger.error('[Reservation] list failed:', error);
    return res.status(500).json({ error: errorMessage(error) });
  }
}
