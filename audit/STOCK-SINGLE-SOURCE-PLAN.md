# One Stock Source — Plan for Task 8.6 / Issue #37

Decision: D31 in `audit/DECISIONS.md`. The app has no production installs.
All stock data is dummy or test data. We remove the legacy stock columns and
keep one source: `batch_stock_by_location` plus the three
`stock_balances` mirror columns (`quantity_physical`, `quantity_reserved`,
`quantity_available`).

Legacy columns to remove:

- `stock_balances.quantity`
- `stock_batches.warehouse_id`

Migration 127 stays unchanged. The drops are two forward migrations:
135 removes `stock_balances.quantity`, and 136 removes
`stock_batches.warehouse_id`. Both are shipped and registered.

## Why the code must move first

SQLite drops a column only when nothing depends on it. The code also still
reads it. If the drop lands first, every read below fails at runtime. So the
order is code, then migration.

## Phase 1 — move the readers

| File | Current read | New source |
|---|---|---|
| `models/StockMovement.ts` `resolveAvailableQuantity` | `stock_balances.quantity` fallback | bin rows; no-coverage fallback removed |
| `models/StockMovement.ts` `sellableAvailabilityByWarehouseSql` flag-off branch | `stock_balances.quantity` | bin rows only |
| `models/Dashboard.ts:153,560` | `COUNT(*) WHERE quantity > 0` | `quantity_physical > 0` |
| `models/Item.ts:313` | `COALESCE(sb.quantity, 0)` | `COALESCE(sb.quantity_physical, 0)` |
| `models/Warehouse.ts:80` | `SUM(sb.quantity)` | `SUM(sb.quantity_physical)` |
| `models/CompanyReport.ts:154,171-186,221-231` | `stock_batches.warehouse_id`, `quantity_remaining` | bin rows, grouped by `locations.warehouse_id` |
| `models/PhysicalCount.ts:380,392` | read/insert `quantity` | `quantity_physical` |
| `models/Production.ts:286,335-348` | read/insert `quantity` | `quantity_physical` |
| `models/Invoice.ts:580` | `quantity` availability check | `quantity_physical` minus reserved, or bin rows |
| `models/PurchaseOrder.ts:1103-1115` | read/insert `quantity` | `quantity_physical` |
| `models/PurchaseReturn.ts:670` | `SELECT quantity` | `quantity_physical` |
| `controllers/inventoryController.ts:599` | `stock_batches.warehouse_id` count | bin rows for that warehouse |
| `config/database.ts` integrity checks | `stock_balances.quantity` | `quantity_physical` |
| `routes/adminHealth.ts` via `getStockDiscrepancies` | `quantity` | `quantity_physical` |

Definition of done for this phase:

```
grep -rn 'stock_balances' server/src --include=*.ts | grep -v quantity_physical \
  | grep -v quantity_reserved | grep -v quantity_available
```

must show no SQL read of a quantity column.

## Phase 2 — remove the direct writes

Every write path below moves `stock_balances.quantity` by hand. The extension
mirror is already refreshed in the same transaction by
`StockMovement.syncStockBalancesExtension`, so the manual arithmetic is the
only thing that must go.

| File | Lines |
|---|---|
| `models/Purchase.ts` | 290-310 |
| `models/PurchaseOrder.ts` | 1103-1120 |
| `models/Production.ts` | 333-348 |
| `models/PhysicalCount.ts` | 385-392, 586, 663 |
| `models/StockMovement.ts` | every `quantity = quantity +/-` on `stock_balances` |
| `models/Invoice.ts` | stock restore/deduct blocks |
| `models/PurchaseReturn.ts` | 670-700 |

Inserts that name the `quantity` column become inserts of
`(item_id, warehouse_id, last_updated)` plus the extension refresh, or
`quantity_physical` when the row is created before the refresh.

## Phase 3 — retire the flag branch

- `add-batch-location-model.sql:24` seed changes `'0'` to `'1'`.
- The flag-off branches that read the dropped columns are deleted. The flag
  may stay as a stored setting for one release, but it no longer selects a
  read source. Tests that force it off must still pass, because both states
  then run the same code.

## Phase 4 — migrations 135 and 136

**Migration 135 is done: `135_drop_legacy_stock_columns.sql`.**
It rebuilds `stock_balances` without `quantity`, keeps the three mirror
columns and the INV-21 CHECK constraints, and copies `quantity` into
`quantity_physical` when the old row held the number. SQLite needs a table
rebuild because the CHECK names the column. FK checks stay off during the
rebuild; the file runs `PRAGMA foreign_key_check` and commits itself.

**Migration 136 is done: `136_drop_stock_batch_warehouse_column.sql`.**
It creates `stock_batches_new` without `warehouse_id`, copies every row,
drops the old table, renames the new table, and recreates the five indexes
(including `idx_stock_batches_item` as `(item_id, received_date)`). It keeps
the `source_type` CHECK, the `quantity_remaining` bounds CHECK and all
foreign keys. The file opens and commits its own transaction.

What moved with 136:

1. Every batch-to-warehouse question now goes through the bin rows:
   `StockMovement.batchWarehouseId` resolves the warehouse of a batch from
   its largest bin, and the expiry, damage and write-off transfers throw a
   clear error when a batch has no bin at all.
2. Reader queries use
   `EXISTS (SELECT 1 FROM batch_stock_by_location bsl JOIN locations l ...)`
   so a batch is attributed to a warehouse only through its bins.
3. `runBackfillBatchLocations` and its `fn.backfillBatchLocations` ledger
   entry are removed; D31 makes the bin the only source, so there is nothing
   left to backfill from.
4. `runBatchSourceTypeRebuild` and `runStockInvariantChecksRebuild` accept
   both table shapes, because they run on every boot after the drop.
5. The idempotency guards in the transfer and write-off helpers run before
   the warehouse lookup. A moved batch has zeroed bins, so the lookup would
   otherwise hide the real reason a retry must fail.

The dev database is rebuilt from migrations, not patched by hand.

Four rehearsals were rescoped for 136, because a batch with no bin can no
longer exist: `bug013LegacyUpgradeRehearsal.test.ts` rehearses 136 on a
populated database, `batchLocationBackfill.test.ts` and
`batchLocationBackfillReserved.test.ts` drive the live write paths and the
idempotent mirror repair (132) instead of replaying 127, and
`deploymentRehearsal.test.ts` flips the flag on a database whose batches
already have bins. `bug013LegacyUpgrade`
keeps its month-of-operations run, so sale, return, transfer and void stay
covered on the upgraded copy.

Retired: `server/scripts/dev/audit-trace.ts` is deleted, with
`auditTraceReadiness.test.ts`. It was a diagnostic harness that hand-wrote
its own SQL, outside `tsconfig`, and CI never ran it. It was already stale
after 135 and crashed on the first scenario after 136. Porting 1200 lines of
hand-rolled writes to the bin model would create a second, weaker stock
implementation, which is exactly what D31 removes. The same accounting paths
are covered by the real suites: accounting invariants A-J, GL parity, batch
and bin invariants, and the deployment rehearsals.

Still open, and not part of the column drop: the flag seed in
`add-batch-location-model.sql` stays `'0'`. That file is a frozen ledgered
migration, and turning reservations on by default is a product call. The
stock reads no longer depend on the flag value.

## Phase 5 — verification

1. Delete and rebuild `database/erp.db` from the migration chain.
2. `GET /api/admin/health/stock-discrepancies` returns count 0.
3. Per-bin drift check (`batchLocationDriftImbalances`) returns no rows.
4. Full server suite in the default mode.
5. Full server suite with `TEST_FORCE_BATCH_LOCATIONS=1`.
6. `npm run typecheck`, `npm run lint`.

Only then is the task complete. The 8.6 box is ticked in
`openspec/changes/inventory-batch-lot-spec/tasks.md`.
