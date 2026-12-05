# Fallow backlog — measured 2026-12-05

Tracking issue: [#35](https://github.com/mfbgull/minierp-flutter/issues/35). This is a point-in-time scan, not a promise. Refresh coverage and rerun before comparing later results.

## Measurement

```bash
fallow health \
  --coverage server/coverage/coverage-final.json \
  --max-crap 30 --no-package-baselines --report-only --format json
```

- Analyzer: Fallow 3.34.1, the version used by CI.
- Coverage file: `server/coverage/coverage-final.json`, generated 2026-11-30 12:44 +0500.
- Raw output: [`audit/fallow-tools/fallow-health-20261205.json`](fallow-tools/fallow-health-20261205.json).
- `--no-package-baselines` exposes inherited findings. `--report-only` avoids treating this inventory as a gate.
- The CI configuration remains unchanged: `new-only`, existing baselines, and existing thresholds.
- Fallow warned that package metadata could not be read because the repository root has no `node_modules`; it also reported an existing unmatched script glob. Treat dependency classification as degraded. Complexity figures remain the scan's reported results.

This scan is not directly comparable to the 2026-11-30 snapshot. Since then, code changed and the coverage file was refreshed. Counts and symbols can shift. Do not interpret the difference as only the effect of issues #53–#55.

## Totals

| Metric | Value |
|---|---:|
| Files analysed | 587 |
| Functions analysed | 8,802 |
| Functions above threshold | **56** |
| Critical / high / moderate | 4 / 15 / 37 |
| Average maintainability | 90.7 |
| Health score | 87.5 (A) |
| Production server findings (`server/src`, excluding tests) | **16** |

| Area | Findings |
|---|---:|
| Production server (`server/src`, excluding tests) | 16 |
| Server scripts | 4 |
| Server tests and fixtures | 13 |
| Audit harness | 11 |
| Tooling | 8 |
| Docs and other | 4 |

## Production server backlog

These are the current 16 `server/src` findings. Values are CRAP (when available), cyclomatic/cognitive complexity, and measured coverage. A dash means Fallow did not report that metric.

| Location | Symbol | CRAP | Cyc/Cog | Coverage |
|---|---|---:|---:|---:|
| `controllers/inventoryController.ts:687` | `createStockMovement` | — | 26/22 | — |
| `config/database.ts:1510` | `<arrow>` | — | 18/18 | — |
| `controllers/inventoryController.ts:1044` | `correctPhysicalCount` | 32.2 | 17/14 | 62.5% |
| `models/Expense.ts:218` | `postEditedExpense` | — | 16/18 | — |
| `models/StockMovement.ts:1832` | `run` | — | 16/16 | — |
| `services/invoiceReturnService.ts:301` | `resolveReturnBins` | — | 14/16 | — |
| `services/storeCreditApplicationService.ts:66` | `<arrow>` | — | 14/19 | — |
| `controllers/invoiceController.ts:1635` | `returnInvoiceItems` | 49.5 | 13/13 | — |
| `models/Invoice.ts:268` | `buildInvoiceInsertParams` | 49.5 | 13/12 | — |
| `controllers/invoiceController.ts:1075` | `assertNoCollapsedReservation` | 43.1 | 12/14 | — |
| `models/Invoice.ts:1744` | `getReturnHistory` | 43.1 | 12/11 | — |
| `models/PurchaseReturn.ts:831` | `transaction` | — | 12/18 | — |
| `controllers/invoiceController.ts:1341` | `transaction` | 31.6 | 10/9 | — |
| `models/OwnerWithdrawal.ts:272` | `restoreConsumption` | — | 10/18 | — |
| `config/database.ts:1650` | `run` | 56 | 7/9 | 0% |
| `scripts/fix-duplicate-purchase.ts:18` | `resolveRepairDatabase` | 56 | 7/6 | — |

Issues #53, #54 and #55 are closed. Do not reopen them from this new scan alone; create a separate issue if a current finding needs work.

## Other findings

The other 40 findings are 4 server scripts, 13 test/fixture functions, 11 audit-harness functions, 8 tooling functions, and 4 docs/other functions. Their exact paths, symbols, and metrics are in the raw JSON evidence. They are lower priority than production request paths and should be addressed when touched or separately prioritized.

## Working rules

1. Before changing a specific finding, create one focused issue and link it to #35.
2. Add characterization tests and confirm current behavior first.
3. Keep behavior, errors, accounting results, and write order unchanged.
4. Run affected tests and relevant accounting invariants.
5. Re-measure with fresh coverage. Report when extraction moves complexity rather than lowering the total.
6. Keep the Fallow gate `new-only`. Do not change baselines or thresholds to hide findings.
