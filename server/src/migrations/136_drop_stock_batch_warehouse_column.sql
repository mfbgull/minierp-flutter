-- D31 (issue #37): one stock source, part 2.
--
-- `stock_batches.warehouse_id` was the pre-location answer to "where is this
-- batch?". The bin rows (batch_stock_by_location -> locations.warehouse_id)
-- answer that now, and migration 127 gave every batch at least one bin row,
-- so the column is a stale duplicate that can disagree with the bins.
--
-- Rebuild without the column. The batch_no uniqueness and the coverage CHECK
-- stay. Indexes are dropped with the old table and re-created here.
--
-- Order matters: create the new table, copy, DROP the old one, then RENAME.
-- A plain ALTER TABLE RENAME rewrites every child FK
-- (batch_stock_by_location.batch_id and friends) to the old table's name,
-- which then disappears with the DROP. Creating and renaming avoids that.
-- FKs are OFF around the rebuild (see runLedgered noTxn).
BEGIN;

CREATE TABLE stock_batches_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_no VARCHAR(50) UNIQUE NOT NULL,
  item_id INTEGER NOT NULL REFERENCES items(id),
  source_type VARCHAR(20) NOT NULL CHECK(source_type IN ('PRODUCTION','PURCHASE','GOODS_RECEIPT','RETURN','ADJUSTMENT','OPENING','TRANSFER','RECON')),
  source_id INTEGER NOT NULL,
  quantity_original DECIMAL(15,3) NOT NULL DEFAULT 0,
  quantity_remaining DECIMAL(15,3) NOT NULL DEFAULT 0
    CHECK(quantity_remaining >= 0 AND quantity_remaining <= quantity_original),
  unit_cost DECIMAL(15,4) NOT NULL DEFAULT 0,
  received_date DATE NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  expiry_date DATE,
  halted BOOLEAN DEFAULT 0,
  halted_reason TEXT
);

INSERT INTO stock_batches_new (id, batch_no, item_id, source_type, source_id,
                               quantity_original, quantity_remaining, unit_cost,
                               received_date, created_at, expiry_date, halted,
                               halted_reason)
SELECT id, batch_no, item_id, source_type, source_id,
       quantity_original, quantity_remaining, unit_cost,
       received_date, created_at, expiry_date, halted, halted_reason
FROM stock_batches;

DROP TABLE stock_batches;

ALTER TABLE stock_batches_new RENAME TO stock_batches;

CREATE INDEX IF NOT EXISTS idx_stock_batches_item ON stock_batches(item_id);
CREATE INDEX IF NOT EXISTS idx_stock_batches_source ON stock_batches(source_type, source_id);
CREATE INDEX IF NOT EXISTS idx_stock_batches_batch_no ON stock_batches(batch_no);
CREATE INDEX IF NOT EXISTS idx_stock_batches_expiry ON stock_batches(expiry_date) WHERE expiry_date IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_stock_batches_expiry_active
  ON stock_batches(expiry_date, quantity_remaining) WHERE quantity_remaining > 0;

COMMIT;