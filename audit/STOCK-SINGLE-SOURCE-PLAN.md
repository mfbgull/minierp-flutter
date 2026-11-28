# One Stock Source — Plan for Task 8.6 / Issue #37

Decision: D31 in `audit/DECISIONS.md`. The app has no production installs.
All stock data is dummy or test data. We remove the legacy stock columns and
keep one source: `batch_stock_by_location` plus the three
`stock_balances` mirror columns (`quantity_physical`, `quantity_reserved`,
`quantity_available`).

Legacy columns to remove:

- `stock_balances.quantity`
- `stock_batches.warehouse_id`

Migration 127 stays unchanged. The drop is a new forward migration, 128.

## Why the code must move first

SQLite drops a column only when nothing depends on it. The code also still
reads it. If migration 128 lands first, every read below fails at runtime.
So the order is code, then migration.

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

## Phase 4 — migration 128

`server/src/migrations/128_drop_legacy_stock_columns.sql`, registered in
`config/database.ts` after 127:

1. Rebuild `stock_balances` without `quantity`, keeping the three mirror
   columns and the CHECK constraints. SQLite needs a table rebuild because
   the CHECK references the column.
2. Rebuild `stock_batches` without `warehouse_id`, after dropping
   `idx_stock_batches_item` (it names the column) and re-creating it as
   `(item_id)`.
3. Keep FK checks off during the rebuild, run `PRAGMA foreign_key_check`,
   then commit.

The dev database is rebuilt from migrations, not patched by hand.

## Phase 5 — verification

1. Delete and rebuild `database/erp.db` from the migration chain.
2. `GET /api/admin/health/stock-discrepancies` returns count 0.
3. Per-bin drift check (`batchLocationDriftImbalances`) returns no rows.
4. Full server suite in the default mode.
5. Full server suite with `TEST_FORCE_BATCH_LOCATIONS=1`.
6. `npm run typecheck`, `npm run lint`.

Only then is the task complete. The 8.6 box is ticked in
`openspec/changes/inventory-batch-lot-spec/tasks.md`.
