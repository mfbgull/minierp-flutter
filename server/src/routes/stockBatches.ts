import { Router } from 'express';
import Database from 'better-sqlite3';
import { authenticateToken } from '../middleware/auth';
import { requirePermission } from '../middleware/requirePermission';
import { validateZodBody, zodBodySchemas } from '../middleware/validation';
import logger from '../utils/logger';
import { parsePageParams, envelope } from '../utils/paginate';
import { isFeatureEnabled } from '../utils/featureFlags';
import { getEffectiveBatchStatus, type BatchStatus } from '../utils/batchStatus';
import ItemModel from '../models/Item';
import { SqlParam, SqlRow } from '../utils/sqlTypes';
import { batchSuppliers, type BatchSupplier } from '../utils/batchSuppliers';

const router = Router();
type BatchLocationRow = {
  location_id: number;
  location_code: string;
  location_name: string;
  quantity_physical: number;
  quantity_reserved: number;
  quantity_available: number;
  status_override: string | null;
  effective_status?: BatchStatus;
};

type BatchListRow = SqlRow & {
  id: number;
  item_id: number;
  item_code: string | null;
  item_name: string | null;
  warehouse_code: string | null;
  warehouse_name: string | null;
  effective_status?: BatchStatus;
  locations?: BatchLocationRow[];
  suppliers?: BatchSupplier[];
};

router.use(authenticateToken);

// Will be injected via initStockBatchesRoutes
let db: Database.Database;

export function initStockBatchesRoutes(database: Database.Database): Router {
  db = database;
  return router;
}

function attachBatchLocations(batches: BatchListRow[]): void {
  for (const batch of batches) {
    const locations = db.prepare(`
      SELECT l.id as location_id, l.location_code, l.location_name,
             bsl.quantity_physical, bsl.quantity_reserved, bsl.quantity_available,
             bsl.status_override
      FROM batch_stock_by_location bsl
      JOIN locations l ON bsl.location_id = l.id
      WHERE bsl.batch_id = ?
    `).all(batch.id) as BatchLocationRow[];
    for (const location of locations) {
      location.effective_status = getEffectiveBatchStatus(db, batch.id, location.location_id);
    }
    batch.locations = locations;
    batch.effective_status = getEffectiveBatchStatus(db, batch.id);
  }
}

function attachSuppliers(batches: BatchListRow[]): void {
  const suppliers = batchSuppliers(db, batches.map(batch => batch.id));
  for (const batch of batches) batch.suppliers = suppliers.get(batch.id);
}

/**
 * GET /api/inventory/stock-batches
 * List batches with optional filters
 */
router.get('/stock-batches', requirePermission('inventory', 'read'), (req, res) => {
  try {
    const { item_id, warehouse_id, halted } = req.query;

    // Task 8.7: bounded listing. Legacy callers (no page/limit params) keep
    // the bare-array response; passing `page` opts into the envelope shape.
    const wantsPagination = req.query.page !== undefined || req.query.limit !== undefined;

    const countSql = `
      SELECT COUNT(*) AS c
      FROM stock_batches sb
      WHERE sb.quantity_remaining > 0
    `;
    let sql = `
      SELECT sb.*,
        i.item_code, i.item_name, i.manufacturer_name,
        w.id AS warehouse_id, w.warehouse_code, w.warehouse_name
      FROM stock_batches sb
      LEFT JOIN items i ON sb.item_id = i.id
      -- D31: the warehouse comes from the bins, the only place it lives now.
      LEFT JOIN warehouses w ON w.id = (
        SELECT l.warehouse_id FROM batch_stock_by_location bsl
        JOIN locations l ON l.id = bsl.location_id
        WHERE bsl.batch_id = sb.id AND bsl.quantity_physical > 0
        ORDER BY bsl.quantity_physical DESC, bsl.id ASC LIMIT 1)
      WHERE sb.quantity_remaining > 0
    `;

    const featureOn = isFeatureEnabled(db, 'feature_batch_locations');
    const params: SqlParam[] = [];
    const countParams: SqlParam[] = [];

    const applyFilters = (target: string, into: SqlParam[]): string => {
      let out = target;
      if (item_id) {
        out += ' AND sb.item_id = ?';
        into.push(Number(item_id));
      }
      if (warehouse_id) {
        out += ' AND EXISTS (SELECT 1 FROM batch_stock_by_location bsl'
          + ' JOIN locations l ON l.id = bsl.location_id'
          + ' WHERE bsl.batch_id = sb.id AND l.warehouse_id = ?)';
        into.push(Number(warehouse_id));
      }
      if (halted !== undefined) {
        out += ' AND sb.halted = ?';
        into.push(halted === 'true' ? 1 : 0);
      }
      return out;
    };
    const filteredCountSql = applyFilters(countSql, countParams);
    sql = applyFilters(sql, params);

    sql += ' ORDER BY sb.received_date ASC, sb.id ASC';

    if (wantsPagination) {
      const { c: total } = db.prepare(filteredCountSql).get(...countParams) as { c: number };
      const p = parsePageParams(req);
      sql += ' LIMIT ? OFFSET ?';
      params.push(p.limit, p.offset);
      const batches = db.prepare(sql).all(...params) as BatchListRow[];
      attachSuppliers(batches);
      if (featureOn) {
        attachBatchLocations(batches);
      }
      res.json({ success: true, data: batches, pagination: envelope(total, p) });
    } else {
      const batches = db.prepare(sql).all(...params) as BatchListRow[];
      attachSuppliers(batches);
      if (featureOn) {
        attachBatchLocations(batches);
      }
      res.json(batches);
    }
  } catch (error: unknown) {
    logger.error('Get stock batches error:', error);
    res.status(500).json({ error: 'Failed to fetch stock batches' });
  }
});

/**
 * PATCH /api/inventory/stock-batches/:id
 * Update batch expiry_date
 */
router.patch('/stock-batches/:id', requirePermission('inventory', 'update'), validateZodBody(zodBodySchemas.batchExpiry), (req, res) => {
  try {
    const batchId = Number(req.params.id);
    const { expiry_date } = req.body;

    const batch = db.prepare('SELECT id, item_id, quantity_remaining FROM stock_batches WHERE id = ?').get(batchId) as { id: number; item_id: number; quantity_remaining: number } | undefined;
    if (!batch) {
      res.status(404).json({ error: 'Batch not found' });
      return;
    }

    // Expired-stock-sale blocking: a batch that still holds stock cannot
    // have its expiry cleared or moved into the past — that would re-open
    // a sale path for already-expired goods. Future dates and edits on
    // fully consumed batches stay allowed.
    const newDate = ItemModel.batchExpiryDate(db, batch.item_id, expiry_date);
    if (batch.quantity_remaining > 0 && (!newDate || newDate < new Date().toISOString().split('T')[0])) {
      logger.warn('Blocked batch expiry edit that would unblock expired stock:', { batchId, requested: newDate });
      res.status(400).json({ error: 'Cannot clear or backdate expiry_date on a batch with remaining stock' });
      return;
    }

    db.prepare(`
      UPDATE stock_batches
      SET expiry_date = ?
      WHERE id = ?
    `).run(newDate, batchId);

    const updated = db.prepare('SELECT * FROM stock_batches WHERE id = ?').get(batchId);
    res.json(updated);
  } catch (error: unknown) {
    logger.error('Update batch expiry error:', error);
    res.status(500).json({ error: 'Failed to update batch expiry date' });
  }
});

/**
 * PATCH /api/inventory/stock-batches/:id/halt
 * Halt a batch (exclude from FEFO consumption)
 */
router.patch('/stock-batches/:id/halt', requirePermission('inventory', 'update'), validateZodBody(zodBodySchemas.batchHalt), (req, res) => {
  try {
    const batchId = Number(req.params.id);
    const { reason } = req.body;

    const batch = db.prepare('SELECT id, halted FROM stock_batches WHERE id = ?').get(batchId) as { id: number; halted: number } | undefined;
    if (!batch) {
      res.status(404).json({ error: 'Batch not found' });
      return;
    }

    if (batch.halted) {
      res.status(400).json({ error: 'Batch is already halted' });
      return;
    }

    db.prepare(`
      UPDATE stock_batches
      SET halted = 1, halted_reason = ?
      WHERE id = ?
    `).run(reason || null, batchId);

    const updated = db.prepare('SELECT * FROM stock_batches WHERE id = ?').get(batchId);
    res.json(updated);
  } catch (error: unknown) {
    logger.error('Halt batch error:', error);
    res.status(500).json({ error: 'Failed to halt batch' });
  }
});

/**
 * PATCH /api/inventory/stock-batches/:id/unhalt
 * Unhalt a batch (re-enable in FEFO consumption)
 */
router.patch('/stock-batches/:id/unhalt', requirePermission('inventory', 'update'), validateZodBody(zodBodySchemas.object), (req, res) => {
  try {
    const batchId = Number(req.params.id);

    const batch = db.prepare('SELECT id, halted FROM stock_batches WHERE id = ?').get(batchId) as { id: number; halted: number } | undefined;
    if (!batch) {
      res.status(404).json({ error: 'Batch not found' });
      return;
    }

    if (!batch.halted) {
      res.status(400).json({ error: 'Batch is not halted' });
      return;
    }

    db.prepare(`
      UPDATE stock_batches
      SET halted = 0, halted_reason = NULL
      WHERE id = ?
    `).run(batchId);

    const updated = db.prepare('SELECT * FROM stock_batches WHERE id = ?').get(batchId);
    res.json(updated);
  } catch (error: unknown) {
    logger.error('Unhalt batch error:', error);
    res.status(500).json({ error: 'Failed to unhalt batch' });
  }
});

export default router;
