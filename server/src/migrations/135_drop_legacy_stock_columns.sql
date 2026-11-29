-- D31 (issue #37): one stock source.
--
-- `stock_balances.quantity` was the pre-migration item/warehouse total. The
-- mirror now lives in quantity_physical / quantity_reserved / quantity_available,
-- and the bins (batch_stock_by_location) are the only per-location truth.
--
-- Every reader now projects quantity_physical, and syncStockBalancesExtension
-- no longer writes `quantity`. The column can go.
--
-- Rebuild without the column. FKs are OFF around the rename so references from
-- other tables are left untouched (see runLedgered noTxn).
BEGIN;

ALTER TABLE stock_balances RENAME TO stock_balances_legacy_drop;

CREATE TABLE stock_balances (
  item_id INTEGER NOT NULL REFERENCES items(id),
  warehouse_id INTEGER NOT NULL REFERENCES warehouses(id),
  -- INV-21: negative stock stays unrepresentable. recordMovement clamps its
  -- incremental delta at 0, then recomputes from bins, so these checks hold.
  quantity_physical DECIMAL(15,3) CHECK(quantity_physical IS NULL OR quantity_physical >= 0),
  quantity_reserved DECIMAL(15,3) CHECK(quantity_reserved IS NULL OR quantity_reserved >= 0),
  quantity_available DECIMAL(15,3) CHECK(quantity_available IS NULL OR quantity_available >= 0),
  last_updated DATETIME DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (item_id, warehouse_id)
);

INSERT INTO stock_balances (item_id, warehouse_id, quantity_physical, quantity_reserved, quantity_available, last_updated)
SELECT item_id, warehouse_id,
       COALESCE(quantity_physical, quantity),
       quantity_reserved,
       COALESCE(quantity_available, quantity_physical, quantity),
       last_updated
FROM stock_balances_legacy_drop;

DROP TABLE stock_balances_legacy_drop;

COMMIT;
