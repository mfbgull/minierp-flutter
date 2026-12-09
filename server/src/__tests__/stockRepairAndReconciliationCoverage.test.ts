import { beforeEach, describe, expect, it } from '@jest/globals';
import Database from 'better-sqlite3';
import db from '../config/database';
import {
  repairLegacyBOMItemsSchema,
  runBatchSourceTypeRebuild,
  runStockCoverageReconciliation,
} from '../config/database';

/**
 * Fallow health remediation — `runBatchSourceTypeRebuild` (CRAP 210),
 * `runStockCoverageReconciliation` mismatch branches and
 * `repairLegacyBOMItemsSchema` legacy-shape branches.
 */

function legacyCoverageDb(): Database.Database {
  const mem = new Database(':memory:');
  mem.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
    CREATE TABLE items (id INTEGER PRIMARY KEY, standard_cost REAL NOT NULL DEFAULT 0);
    CREATE TABLE stock_balances (
      item_id INTEGER NOT NULL,
      warehouse_id INTEGER NOT NULL,
      quantity REAL NOT NULL,
      PRIMARY KEY (item_id, warehouse_id)
    );
    CREATE TABLE stock_batches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      batch_no TEXT UNIQUE NOT NULL,
      item_id INTEGER NOT NULL,
      warehouse_id INTEGER NOT NULL,
      source_type TEXT NOT NULL,
      source_id INTEGER NOT NULL,
      quantity_original REAL NOT NULL,
      quantity_remaining REAL NOT NULL,
      unit_cost REAL NOT NULL,
      received_date TEXT NOT NULL
    );
    CREATE TABLE stock_movements (
      item_id INTEGER NOT NULL,
      warehouse_id INTEGER NOT NULL,
      quantity REAL NOT NULL,
      unit_cost REAL NOT NULL,
      movement_type TEXT NOT NULL
    );
    CREATE TABLE chart_of_accounts (id INTEGER PRIMARY KEY, code TEXT NOT NULL UNIQUE);
    CREATE TABLE journal_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      reference_type TEXT,
      reference_id INTEGER,
      entry_date TEXT,
      description TEXT,
      debit_account TEXT,
      credit_account TEXT,
      amount REAL,
      voided INTEGER
    );
    CREATE TABLE journal_lines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      journal_entry_id INTEGER NOT NULL,
      account_id INTEGER NOT NULL,
      debit REAL NOT NULL,
      credit REAL NOT NULL,
      description TEXT,
      line_date TEXT
    );
    INSERT INTO chart_of_accounts (id, code) VALUES (1, '1200'), (2, '4000');
  `);
  return mem;
}

function legacyBatchDb(extraColumns = false, withWarehouse = true): Database.Database {
  const mem = new Database(':memory:');
  // D31: migration 136 drops warehouse_id, so after it the rebuild runs on a
  // table that no longer has the column. The function must accept both shapes.
  const warehouseColumn = withWarehouse ? 'warehouse_id INTEGER NOT NULL,' : '';
  mem.exec(`
    CREATE TABLE items (id INTEGER PRIMARY KEY);
    CREATE TABLE warehouses (id INTEGER PRIMARY KEY);
    CREATE TABLE goods_receipt_items (id INTEGER PRIMARY KEY);
    CREATE TABLE stock_batches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      batch_no TEXT UNIQUE NOT NULL,
      item_id INTEGER NOT NULL,
      ${warehouseColumn}
      source_type TEXT NOT NULL CHECK(source_type IN ('PURCHASE','PRODUCTION')),
      source_id INTEGER NOT NULL,
      quantity_original REAL NOT NULL DEFAULT 0,
      quantity_remaining REAL NOT NULL DEFAULT 0,
      unit_cost REAL NOT NULL DEFAULT 0,
      received_date TEXT NOT NULL
    );
  `);
  if (extraColumns) {
    mem.exec(`
      ALTER TABLE stock_batches ADD COLUMN created_at TIMESTAMP;
      ALTER TABLE stock_batches ADD COLUMN expiry_date DATE;
      ALTER TABLE stock_batches ADD COLUMN halted BOOLEAN;
      ALTER TABLE stock_batches ADD COLUMN halted_reason TEXT;
    `);
  }
  mem.prepare('INSERT INTO items (id) VALUES (1)').run();
  mem.prepare('INSERT INTO warehouses (id) VALUES (1)').run();
  mem.prepare('INSERT INTO goods_receipt_items (id) VALUES (9)').run();
  const insert = mem.prepare(
    `INSERT INTO stock_batches (batch_no, item_id, ${withWarehouse ? 'warehouse_id, ' : ''}source_type, source_id, quantity_original, quantity_remaining, unit_cost, received_date)
     VALUES (?, 1, ${withWarehouse ? '1, ' : ''}?, ?, 2, 2, 5, '2026-01-01')`
  );
  insert.run('LEG-RECON', 'PURCHASE', 0);
  insert.run('LEG-GR', 'PURCHASE', 9);
  insert.run('LEG-PROD', 'PRODUCTION', 7);
  return mem;
}

describe('runStockCoverageReconciliation legacy mismatch paths', () => {
  it('mints one costed RECON layer and balanced GL lines for under-coverage, then replays as a no-op', () => {
    const mem = legacyCoverageDb();
    mem.prepare('INSERT INTO items (id, standard_cost) VALUES (1, 3)').run();
    mem.prepare('INSERT INTO stock_balances (item_id, warehouse_id, quantity) VALUES (1, 1, 5)').run();
    mem.prepare(`
      INSERT INTO stock_movements (item_id, warehouse_id, quantity, unit_cost, movement_type)
      VALUES (1, 1, 2, 4, 'PURCHASE'), (1, 1, 2, 6, 'PRODUCTION')
    `).run();

    runStockCoverageReconciliation(mem);

    const layer = mem.prepare(
      `SELECT batch_no, source_type, quantity_original, quantity_remaining, unit_cost
       FROM stock_batches`
    ).get();
    expect(layer).toMatchObject({
      source_type: 'RECON',
      quantity_original: 5,
      quantity_remaining: 5,
      unit_cost: 5,
    });
    const entryCount = (mem.prepare('SELECT COUNT(*) AS count FROM journal_entries').get() as { count: number }).count;
    const lineCount = (mem.prepare('SELECT COUNT(*) AS count FROM journal_lines').get() as { count: number }).count;
    expect(entryCount).toBe(1);
    expect(lineCount).toBe(2);
    expect(mem.prepare('SELECT debit, credit FROM journal_lines ORDER BY id').all()).toEqual([
      { debit: 25, credit: 0 },
      { debit: 0, credit: 25 },
    ]);

    runStockCoverageReconciliation(mem);

    expect((mem.prepare('SELECT COUNT(*) AS count FROM stock_batches').get() as { count: number }).count).toBe(1);
    expect((mem.prepare('SELECT COUNT(*) AS count FROM journal_entries').get() as { count: number }).count).toBe(entryCount);
    expect((mem.prepare('SELECT COUNT(*) AS count FROM journal_lines').get() as { count: number }).count).toBe(lineCount);
    mem.close();
  });

  it('trims newest layers first for over-coverage without posting a reconciliation entry', () => {
    const mem = legacyCoverageDb();
    mem.prepare('INSERT INTO items (id, standard_cost) VALUES (1, 3)').run();
    mem.prepare('INSERT INTO stock_balances (item_id, warehouse_id, quantity) VALUES (1, 1, 3)').run();
    const insert = mem.prepare(`
      INSERT INTO stock_batches
        (batch_no, item_id, warehouse_id, source_type, source_id,
         quantity_original, quantity_remaining, unit_cost, received_date)
      VALUES (?, 1, 1, 'PURCHASE', 1, ?, ?, 4, ?)
    `);
    insert.run('OLD', 2, 2, '2026-01-01');
    insert.run('NEW', 4, 4, '2026-02-01');

    runStockCoverageReconciliation(mem);

    expect(mem.prepare('SELECT batch_no, quantity_remaining FROM stock_batches ORDER BY received_date').all()).toEqual([
      { batch_no: 'OLD', quantity_remaining: 2 },
      { batch_no: 'NEW', quantity_remaining: 1 },
    ]);
    expect((mem.prepare('SELECT COUNT(*) AS count FROM journal_entries').get() as { count: number }).count).toBe(0);
    mem.close();
  });

  it('rolls back the batch, sequence, and journal header when GL line posting fails', () => {
    const mem = legacyCoverageDb();
    mem.prepare('INSERT INTO items (id, standard_cost) VALUES (1, 3)').run();
    mem.prepare('INSERT INTO stock_balances (item_id, warehouse_id, quantity) VALUES (1, 1, 5)').run();
    mem.exec(`
      CREATE TRIGGER fail_reconciliation_line
      BEFORE INSERT ON journal_lines
      BEGIN
        SELECT RAISE(ABORT, 'reconciliation line failure');
      END
    `);

    expect(() => runStockCoverageReconciliation(mem)).toThrow(/reconciliation line failure/);
    expect((mem.prepare('SELECT COUNT(*) AS count FROM stock_batches').get() as { count: number }).count).toBe(0);
    expect((mem.prepare('SELECT COUNT(*) AS count FROM settings').get() as { count: number }).count).toBe(0);
    expect((mem.prepare('SELECT COUNT(*) AS count FROM journal_entries').get() as { count: number }).count).toBe(0);
    expect((mem.prepare('SELECT COUNT(*) AS count FROM journal_lines').get() as { count: number }).count).toBe(0);
    mem.close();
  });
});

describe('runBatchSourceTypeRebuild', () => {
  it('widens a legacy CHECK and re-stamps every namespace', () => {
    const mem = legacyBatchDb();

    runBatchSourceTypeRebuild(mem);

    const rows = mem
      .prepare('SELECT batch_no, source_type FROM stock_batches ORDER BY id')
      .all() as Array<{ batch_no: string; source_type: string }>;
    expect(rows).toEqual([
      { batch_no: 'LEG-RECON', source_type: 'RECON' },
      { batch_no: 'LEG-GR', source_type: 'GOODS_RECEIPT' },
      { batch_no: 'LEG-PROD', source_type: 'PRODUCTION' },
    ]);
    const sql = (
      mem.prepare(`SELECT sql FROM sqlite_master WHERE name = 'stock_batches'`).get() as {
        sql: string;
      }
    ).sql;
    expect(sql).toContain("'RECON'");
    mem.close();
  });

  it('restores foreign-key enforcement and rebuilds stock indexes', () => {
    const mem = legacyBatchDb();
    mem.pragma('foreign_keys = ON');

    runBatchSourceTypeRebuild(mem);

    expect(mem.pragma('foreign_keys', { simple: true })).toBe(1);
    const indexes = (mem.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='stock_batches'")
      .all() as Array<{ name: string }>).map((row) => row.name);
    expect(indexes).toEqual(expect.arrayContaining([
      'idx_stock_batches_item',
      'idx_stock_batches_source',
      'idx_stock_batches_batch_no',
    ]));
    expect(mem.prepare("PRAGMA foreign_key_check('stock_batches')").all()).toEqual([]);
    mem.close();
  });

  it('rolls back the rebuild and restores foreign keys when the copy fails', () => {
    const mem = legacyBatchDb();
    mem.pragma('foreign_keys = ON');
    mem.exec('DROP TABLE goods_receipt_items');

    expect(() => runBatchSourceTypeRebuild(mem)).toThrow(/no such table: goods_receipt_items/);

    expect(mem.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(mem.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='stock_batches'").get())
      .toEqual({ name: 'stock_batches' });
    expect(mem.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='stock_batches_new'").get())
      .toBeUndefined();
    expect(mem.prepare('SELECT COUNT(*) AS n FROM stock_batches').get()).toEqual({ n: 3 });
    mem.close();
  });

  it('keeps optional columns that the legacy table carried', () => {
    const mem = legacyBatchDb(true);
    mem.prepare(
      `UPDATE stock_batches SET created_at = '2026-01-02', expiry_date = '2027-01-01',
         halted = 1, halted_reason = 'qa' WHERE batch_no = 'LEG-PROD'`
    ).run();

    runBatchSourceTypeRebuild(mem);

    const row = mem
      .prepare(
        `SELECT created_at, expiry_date, halted, halted_reason FROM stock_batches
         WHERE batch_no = 'LEG-PROD'`
      )
      .get() as Record<string, unknown>;
    expect(row).toMatchObject({
      created_at: '2026-01-02',
      expiry_date: '2027-01-01',
      halted: 1,
      halted_reason: 'qa',
    });
    mem.close();
  });

  it('accepts the post-136 shape, where warehouse_id is already gone', () => {
    const mem = legacyBatchDb(false, false);

    runBatchSourceTypeRebuild(mem);

    const columns = (mem.prepare(`SELECT name FROM pragma_table_info('stock_batches')`).all() as Array<{ name: string }>)
      .map((c) => c.name);
    expect(columns).not.toContain('warehouse_id');
    const rows = mem
      .prepare('SELECT batch_no, source_type FROM stock_batches ORDER BY id')
      .all() as Array<{ batch_no: string; source_type: string }>;
    expect(rows).toEqual([
      { batch_no: 'LEG-RECON', source_type: 'RECON' },
      { batch_no: 'LEG-GR', source_type: 'GOODS_RECEIPT' },
      { batch_no: 'LEG-PROD', source_type: 'PRODUCTION' },
    ]);
    mem.close();
  });

  it('no-ops when the table is already widened', () => {
    const mem = legacyBatchDb();
    runBatchSourceTypeRebuild(mem);
    expect(() => runBatchSourceTypeRebuild(mem)).not.toThrow();
    mem.close();
  });
});

describe('runStockCoverageReconciliation mismatches', () => {
  let underItem = 0;
  let overItem = 0;
  let warehouseId = 0;

  beforeEach(() => {
    db.prepare('DELETE FROM batch_stock_by_location').run();
    db.prepare('DELETE FROM stock_balances').run();
    db.prepare('DELETE FROM stock_batches').run();
    const warehouse = db
      .prepare(
        `INSERT INTO warehouses (warehouse_code, warehouse_name) VALUES ('COV-WH', 'Coverage WH')`
      )
      .run();
    warehouseId = Number(warehouse.lastInsertRowid);
    underItem = Number(
      db
        .prepare(
          `INSERT INTO items (item_code, item_name, standard_cost)
           VALUES ('COV-UNDER', 'Under', 10)`
        )
        .run().lastInsertRowid
    );
    overItem = Number(
      db
        .prepare(
          `INSERT INTO items (item_code, item_name, standard_cost)
           VALUES ('COV-OVER', 'Over', 4)`
        )
        .run().lastInsertRowid
    );
    const balance = db.prepare(
      `INSERT INTO stock_balances (item_id, warehouse_id, quantity_physical) VALUES (?, ?, ?)`
    );
    balance.run(underItem, warehouseId, 5);
    balance.run(overItem, warehouseId, 2);
    db.prepare(
      `INSERT INTO stock_batches (
         batch_no, item_id, source_type, source_id,
         quantity_original, quantity_remaining, unit_cost, received_date
       ) VALUES ('COV-OVER-BATCH', ?, 'PURCHASE', 1, 5, 5, 4, '2026-01-01')`
    ).run(overItem);
  });

  it('is a no-op once D31 drops stock_balances.quantity', () => {
    // Migration 135 removes the column this repair compared with the batch
    // layers. Nothing is left to reconcile, so it must not mint, trim or post.
    const batchesBefore = (
      db.prepare('SELECT COUNT(*) AS n FROM stock_batches').get() as { n: number }
    ).n;
    const entriesBefore = (
      db.prepare('SELECT COUNT(*) AS n FROM journal_entries').get() as { n: number }
    ).n;

    runStockCoverageReconciliation(db);
    runStockCoverageReconciliation(db);

    expect(
      (db.prepare('SELECT COUNT(*) AS n FROM stock_batches').get() as { n: number }).n
    ).toBe(batchesBefore);
    expect(
      (db.prepare('SELECT COUNT(*) AS n FROM journal_entries').get() as { n: number }).n
    ).toBe(entriesBefore);
    const balances = db
      .prepare('SELECT item_id, quantity_physical FROM stock_balances ORDER BY item_id')
      .all();
    expect(balances).toEqual([
      { item_id: underItem, quantity_physical: 5 },
      { item_id: overItem, quantity_physical: 2 },
    ]);
  });
});

interface LegacyShape {
  unitCost: boolean;
  createdAt: boolean;
}

function legacyBomDb(shape: LegacyShape): Database.Database {
  const mem = new Database(':memory:');
  mem.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY);
    CREATE TABLE items (id INTEGER PRIMARY KEY);
    CREATE TABLE bom (
      id INTEGER PRIMARY KEY,
      bom_no TEXT,
      finished_item_id INTEGER,
      quantity REAL,
      is_active INTEGER,
      notes TEXT,
      created_by INTEGER,
      created_at TEXT,
      updated_at TEXT
    );
    CREATE TABLE boms (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bom_no TEXT UNIQUE NOT NULL,
      bom_name TEXT NOT NULL,
      finished_item_id INTEGER NOT NULL,
      quantity REAL NOT NULL DEFAULT 1,
      description TEXT,
      is_active INTEGER DEFAULT 1,
      created_by INTEGER,
      created_at TEXT,
      updated_at TEXT
    );
  `);
  const cols = ['id INTEGER PRIMARY KEY', 'bom_id INTEGER REFERENCES bom(id)', 'item_id INTEGER', 'quantity REAL NOT NULL'];
  if (shape.unitCost) cols.push('unit_cost REAL');
  if (shape.createdAt) cols.push('created_at TEXT');
  mem.exec(`CREATE TABLE bom_items (${cols.join(', ')})`);
  mem.prepare('INSERT INTO users (id) VALUES (7)').run();
  mem.prepare('INSERT INTO items (id) VALUES (1)').run();
  mem.prepare('INSERT INTO items (id) VALUES (2)').run();
  return mem;
}

describe('repairLegacyBOMItemsSchema legacy shapes', () => {
  it('roughly migrates headers and items when every legacy column exists', () => {
    const mem = legacyBomDb({ unitCost: true, createdAt: true });
    mem.prepare(
      `INSERT INTO bom (id, bom_no, finished_item_id, quantity, is_active, notes, created_by)
       VALUES (1, 'BOM-LEG-1', 1, 2, 1, 'legacy', 7)`
    ).run();
    mem.prepare(`INSERT INTO bom (id, bom_no) VALUES (2, '')`).run();
    // The second header's generated number already exists => reuse branch.
    mem.prepare(
      `INSERT INTO boms (id, bom_no, bom_name, finished_item_id, quantity)
       VALUES (5, 'BOM-2', 'existing', 1, 1)`
    ).run();
    const insert = mem.prepare(
      `INSERT INTO bom_items (id, bom_id, item_id, quantity, unit_cost, created_at)
       VALUES (?, ?, ?, ?, 3, '2026-01-01')`
    );
    insert.run(1, 1, 1, 2);
    insert.run(2, 1, 999, 1); // orphan item
    insert.run(3, 2, 2, 1);

    repairLegacyBOMItemsSchema(mem);

    expect(
      (mem.prepare('SELECT COUNT(*) AS n FROM bom_items').get() as { n: number }).n
    ).toBe(2);
    expect(
      (mem.prepare('SELECT COUNT(*) AS n FROM bom_items_legacy').get() as { n: number }).n
    ).toBe(3);
    mem.close();
  });

  it('allocates a fresh header id and falls back to defaults', () => {
    const mem = legacyBomDb({ unitCost: true, createdAt: true });
    mem.prepare(
      `INSERT INTO boms (id, bom_no, bom_name, finished_item_id, quantity)
       VALUES (1, 'BOM-TAKEN', 'taken', 1, 1)`
    ).run();
    mem.prepare(`INSERT INTO bom (id, bom_no, finished_item_id) VALUES (1, 'BOM-NEW', 1)`).run();
    mem.prepare(`INSERT INTO bom (id, bom_no) VALUES (2, NULL)`).run();

    repairLegacyBOMItemsSchema(mem);

    const headers = mem
      .prepare('SELECT id, bom_no, quantity, is_active, created_by FROM boms ORDER BY bom_no')
      .all() as Array<Record<string, unknown>>;
    expect(headers).toEqual([
      { id: 3, bom_no: 'BOM-2', quantity: 1, is_active: 1, created_by: 7 },
      expect.objectContaining({ id: 2, bom_no: 'BOM-NEW', quantity: 1, is_active: 1, created_by: 7 }),
      { id: 1, bom_no: 'BOM-TAKEN', quantity: 1, is_active: 1, created_by: null },
    ]);
    mem.close();
  });

  it('handles unit_cost-only legacy tables', () => {
    const mem = legacyBomDb({ unitCost: true, createdAt: false });
    mem.prepare(`INSERT INTO bom (id, bom_no) VALUES (1, 'BOM-U')`).run();
    mem.prepare(`INSERT INTO bom_items (id, bom_id, item_id, quantity, unit_cost) VALUES (1, 1, 1, 1, 5)`).run();

    repairLegacyBOMItemsSchema(mem);

    expect(
      mem.prepare('SELECT unit_cost FROM bom_items WHERE id = 1').get()
    ).toEqual({ unit_cost: 5 });
    mem.close();
  });

  it('handles created_at-only legacy tables', () => {
    const mem = legacyBomDb({ unitCost: false, createdAt: true });
    mem.prepare(`INSERT INTO bom (id, bom_no) VALUES (1, 'BOM-C')`).run();
    mem.prepare(`INSERT INTO bom_items (id, bom_id, item_id, quantity, created_at) VALUES (1, 1, 1, 1, '2026-02-02')`).run();

    repairLegacyBOMItemsSchema(mem);

    expect(
      mem.prepare('SELECT created_at FROM bom_items WHERE id = 1').get()
    ).toEqual({ created_at: '2026-02-02' });
    mem.close();
  });

  it('handles legacy tables with neither optional column', () => {
    const mem = legacyBomDb({ unitCost: false, createdAt: false });
    mem.prepare(`INSERT INTO bom (id, bom_no) VALUES (1, 'BOM-N')`).run();
    mem.prepare(`INSERT INTO bom_items (id, bom_id, item_id, quantity) VALUES (1, 1, 1, 1)`).run();

    repairLegacyBOMItemsSchema(mem);

    expect(mem.prepare('SELECT unit_cost, created_at FROM bom_items WHERE id = 1').get()).toEqual({
      unit_cost: null,
      created_at: expect.any(String),
    });
    mem.close();
  });

  it('refuses to overwrite an existing archive', () => {
    const mem = legacyBomDb({ unitCost: true, createdAt: true });
    mem.exec('CREATE TABLE bom_items_legacy (id INTEGER PRIMARY KEY)');
    mem.prepare(`INSERT INTO bom (id, bom_no) VALUES (1, 'BOM-X')`).run();
    mem.prepare(`INSERT INTO bom_items (id, bom_id, item_id, quantity) VALUES (1, 1, 1, 1)`).run();

    expect(() => repairLegacyBOMItemsSchema(mem)).toThrow(
      'bom_items_legacy already exists'
    );
    mem.close();
  });

  it('ignores tables that already use the current schema', () => {
    const mem = new Database(':memory:');
    mem.exec(`
      CREATE TABLE items (id INTEGER PRIMARY KEY);
      CREATE TABLE boms (id INTEGER PRIMARY KEY, bom_no TEXT);
      CREATE TABLE bom_items (id INTEGER PRIMARY KEY, bom_id INTEGER REFERENCES boms(id), item_id INTEGER, quantity REAL NOT NULL);
    `);
    expect(() => repairLegacyBOMItemsSchema(mem)).not.toThrow();
    mem.close();
  });
});
