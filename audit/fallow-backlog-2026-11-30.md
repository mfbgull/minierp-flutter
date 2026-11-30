# Fallow backlog — measured 2026-11-30

Tracking issue: **#35**. This file is the source list for that issue. It is a
snapshot, not a promise: re-measure after a coverage refresh before using the
numbers again.

## How this was measured

```
npx --yes fallow@3.34.1 health \
  --coverage server/coverage/coverage-final.json \
  --max-crap 30 --no-package-baselines --format json
```

- Same analyzer version as the CI gate (3.34.1).
- `--no-package-baselines` on purpose: the gate hides inherited findings, and
  this scan needs to see them.
- The raw result is saved as `audit/fallow-tools/fallow-health-20261130.json`.
- The gate configuration is untouched: `new-only`, same three baselines, same
  thresholds.

**Coverage caveat.** The coverage file is from 2026-11-28, before #34 and #38
landed. Functions added or renamed after that date have no measured CRAP, so
they are ranked by complexity only. Examples: `prepareWriteOff` (37.1 without
coverage, moderate), `restoreSaleBatch` and `consumeInvoiceItems` (no CRAP at
all). Re-run coverage before a before/after comparison.

## Totals

| Metric | Value |
|---|---:|
| Files analysed | 584 |
| Functions analysed | 8733 |
| Functions above threshold | **77** |
| Critical | 6 |
| High | 21 |
| Moderate | 50 |
| Average maintainability | 90.7 |
| Production findings (`server/src`, no tests) | 35 |

The rest: 13 test/fixture functions, 9 audit-harness functions, and 20
script or tool functions.

## Tier 1 — money path, production code

| # | Location | Symbol | CRAP | Cyc/Cog | Coverage | Issue |
|---|---|---|---:|---:|---:|---|
| 1 | `controllers/invoiceController.ts:602` | `transaction` (invoice edit) | 78.4 | 77/104 | 94% | #53 |
| 2 | `services/InvoiceCreationService.ts:357` | `consumeInvoiceItems` | 88 | 18/32 | — | #54 |
| 3 | `models/Invoice.ts:806` | `restoreSaleBatch` | — | 21/41 | — | #55 |
| 4 | `models/Invoice.ts:687` | `reverseInvoiceItemStock` | — | 17/18 | — | #55 |
| 5 | `models/Invoice.ts:963` | `reconsumeRestoredInvoiceItems` | — | 14/24 | — | #55 |
| 6 | `models/PurchaseReturn.ts:603` | `transaction` | 63.6 | 15/15 | — | — |
| 7 | `models/StockMovement.ts:1832` | `run` | 71.3 | 16/16 | — | — |
| 8 | `models/Reports.ts:1017` | `getCashMovements` | 56.3 | 14/14 | — | — |
| 9 | `models/PurchaseReturn.ts:831` | `transaction` | 43.1 | 12/18 | — | — |
| 10 | `models/StockMovement.ts:765` | `postFinancialEntryForAdjustment` | 43.1 | 12/9 | — | — |
| 11 | `models/StockMovement.ts:1334` | `consumeAgainstReservation` | 37.1 | 11/13 | — | — |
| 12 | `models/SupplierRefundClaim.ts:295` | `prepareWriteOff` | 37.1 | 11/10 | — | — |

Rows 6–12 stay in the backlog. Each becomes its own issue when it is picked,
per the #35 rule: one finding, one issue, characterization tests first.

## Tier 2 — config, controllers, services

| Location | Symbol | CRAP | Cyc/Cog |
|---|---|---:|---:|
| `config/database.ts:1510` | `<arrow>` | 88 | 18/18 |
| `config/database.ts:308` | `runLedgered` | 37.1 | 11/14 |
| `config/database.ts:1051` | `repairLegacyBOMItemsSchema` | 31.6 | 10/9 |
| `controllers/inventoryController.ts:687` | `createStockMovement` | — | 26/22 |
| `controllers/inventoryController.ts:1044` | `correctPhysicalCount` | 32.2 | 17/14 |
| `controllers/inventoryController.ts:1465` | `parseBatchReconcileRequest` | 43.1 | 12/10 |
| `controllers/accountingController.ts:382` | `parseSettleOverheadBody` | 43.1 | 12/10 |
| `services/InvoiceCreationService.ts:125` | `validateInput` | 43.1 | 12/14 |
| `services/invoiceReturnService.ts:301` | `resolveReturnBins` | — | 14/16 |
| `services/storeCreditApplicationService.ts:66` | `<arrow>` | — | 14/19 |
| `models/PurchaseReturn.ts:469` | `getAll` | 49.5 | 13/12 |
| `models/PurchaseReturn.ts:565` | `assertDispositionAllowed` | 31.6 | 10/12 |
| `models/StockMovement.ts:474` | `transaction` | 49.5 | 13/13 |
| `models/StockMovement.ts:611` | `getAll` | 49.5 | 13/12 |
| `models/StockMovement.ts:915` | `getStockBalances` | 31.6 | 10/9 |
| `models/StockMovement.ts:1578` | `run` | 43.1 | 12/11 |
| `models/StockMovement.ts:1695` | `run` | 37.1 | 11/10 |
| `models/StockMovement.ts:2003` | `run` | 31.6 | 10/11 |
| `models/Expense.ts:218` | `postEditedExpense` | — | 16/18 |
| `models/OwnerWithdrawal.ts:272` | `restoreConsumption` | — | 10/18 |

## Tier 3 — scripts, tests and audit harnesses

These are worked only when their area is touched. They are fixtures, CLIs and
forensic harnesses, not production request paths. The full rows are in the JSON
evidence:

- `server/scripts/`: 9 findings. Largest: `verify-reversal-rules.ts` `main`
  (CRAP 380), `backfill-batches.ts` `backfillProductions` (90),
  `repair-stock.ts`, `fix-duplicate-purchase.ts`.
- `server/src/__tests__/`: 13 findings, all fixture/seed helpers or long
  `it()` bodies.
- `audit/accounting-audit/`: 11 findings; manual audit scenarios.
- `tool/`, `docs/superpowers/verification/`, `server/server.ts`: 9 findings.

## How to work an item

1. Pick the finding and open one issue for it. Link #35.
2. Write characterization tests first and watch them pass on the current code.
3. Refactor. Keep behavior, error statuses and write order identical.
4. Run the affected suites, plus the accounting invariants for money paths.
5. Re-measure with fresh coverage. If the score only moved branches, say so.
6. Close the issue; tick the row here.

Hard rules from #35 and D20: keep the gate `new-only`; do not baseline
locally; do not raise a threshold to hide a finding.
