# Fallow backlog — measured 2026-12-10

Tracking issue: [#35](https://github.com/mfbgull/minierp-flutter/issues/35). This is a point-in-time scan. Refresh coverage and metrics before making later comparisons.

## Measurement

```bash
TZ=UTC NODE_OPTIONS=--max-old-space-size=8192 npm --prefix server test -- --silent --coverage
npx --yes fallow@3.34.1 health \
  --coverage server/coverage/coverage-final.json \
  --max-crap 30 --no-package-baselines --report-only --format json
npx --yes fallow@3.34.1 audit --base HEAD
```

- Analyzer: Fallow 3.34.1, the version used by CI.
- Coverage: `server/coverage/coverage-final.json`, generated 2026-12-10 at 15:37 +0500 by the full UTC server suite.
- Raw health output: [`audit/fallow-tools/fallow-health-20261210.json`](fallow-tools/fallow-health-20261210.json).
- `--no-package-baselines` exposes inherited findings. `--report-only` keeps this inventory separate from the CI gate.
- The CI configuration remains unchanged: `new-only`, existing baselines, and existing thresholds.
- Fallow reported that repository-root `node_modules` is missing, which degrades package and dependency classification. It also reported the existing unmatched `server/scripts/*.js` glob. Boundaries and rule packs are not configured, so those detectors did not run.

This scan uses fresh post-#79 coverage. Older counts are not directly comparable because source, tests, and coverage changed.

## Totals

| Metric | Value |
|---|---:|
| Files analysed | 593 |
| Functions analysed | 9,094 |
| Functions above threshold | **27** |
| Critical / high / moderate | 0 / 9 / 18 |
| Average maintainability | 90.8 |
| Health score | 87.5 (A) |
| Production server findings (`server/src`, excluding tests) | **0** |

| Area | Findings |
|---|---:|
| Production server (`server/src`, excluding tests) | 0 |
| Server tests and fixtures | 12 |
| Audit harness | 11 |
| Server scripts | 2 |
| Docs / verification helpers | 2 |

## Server tests and fixtures

Values are CRAP, cyclomatic/cognitive complexity, and coverage tier reported by Fallow.

| Location | Symbol | CRAP | Cyc/Cog | Coverage |
|---|---|---:|---:|---|
| `server/src/__tests__/batchLocationWriteGuard.test.ts:95` | `findGatedTableWrites` | 79.4 | 17/27 | partial |
| `server/src/__tests__/deploymentRehearsal.test.ts:82` | `sell` | 71.3 | 16/15 | partial |
| `server/src/__tests__/glPostingMatrix.test.ts:259` | `it("SO conversion produces subledger row plu...")` | 63.6 | 15/6 | partial |
| `server/src/__tests__/purchaseReturn.test.ts:168` | `seedPO` | 63.6 | 15/14 | partial |
| `server/src/__tests__/purchaseReturn.test.ts:69` | `seedPurchase` | 56.3 | 14/13 | partial |
| `server/src/__tests__/accountingInvariants.test.ts:470` | `it("voiding a stock transfer twice: second a...")` | 37.1 | 11/7 | partial |
| `server/src/__tests__/auditRegression9.test.ts:469` | `it("splits materials + overhead between outp...")` | 37.1 | 11/3 | partial |
| `server/src/__tests__/search.test.ts:13` | `createFixture` | 37.1 | 11/11 | partial |
| `server/src/__tests__/accountingInvariants.test.ts:170` | `it("holds after invoice → payment → return →...")` | 31.6 | 10/5 | partial |
| `server/src/__tests__/cashTruth.test.ts:68` | `it("an unpaid purchase contributes nothing t...")` | 31.6 | 10/5 | partial |
| `server/src/__tests__/purchaseVoid.test.ts:33` | `seedPurchase` | 31.6 | 10/9 | partial |
| `server/src/__tests__/reverseStockRestock.test.ts:444` | `it("return 2 then return 3 on same item; eac...")` | 31.6 | 10/3 | partial |

## Audit harness

These are test and verification tools, not production request paths.

| Location | Symbol | CRAP | Cyc/Cog | Coverage |
|---|---|---:|---:|---|
| `audit/accounting-audit/tests/backend-controls.cjs:8` | `main` | 72 | 8/6 | none |
| `audit/accounting-audit/tests/oracle-lifecycle.cjs:85` | `<arrow>` | 72 | 8/12 | none |
| `audit/accounting-audit/tests/oracle-supplement.cjs:27` | `family("3b")` | 72 | 8/12 | none |
| `audit/accounting-audit/tests/oracle-lifecycle.cjs:53` | `api` | 56 | 7/6 | none |
| `audit/accounting-audit/run-verification.cjs:84` | `<arrow>` | 30 | 5/10 | none |
| `audit/accounting-audit/run-verification.cjs:95` | `<arrow>` | 30 | 5/4 | none |
| `audit/accounting-audit/tests/backend-count-risk.cjs:8` | `main` | 30 | 5/3 | none |
| `audit/accounting-audit/tests/backend-extension.cjs:8` | `main` | 30 | 5/2 | none |
| `audit/accounting-audit/tests/oracle-lifecycle.cjs:73` | `family` | 30 | 5/4 | none |
| `audit/accounting-audit/tests/oracle-supplement.cjs:3` | `family("3c")` | 30 | 5/5 | none |
| `audit/accounting-audit/tests/oracle-supplement.cjs:74` | `family("2b")` | 30 | 5/4 | none |

## Server scripts and documentation helpers

| Location | Symbol | CRAP | Cyc/Cog | Coverage |
|---|---|---:|---:|---|
| `server/scripts/apply-customer15-correction.ts:147` | `<arrow>` | 30 | 5/6 | 0% |
| `server/scripts/rollback-customer15-correction.ts:40` | `<arrow>` | 30 | 5/4 | 0% |
| `docs/superpowers/verification/unapplied-cash-stage-d.cjs:76` | `main` | 42 | 6/4 | none |
| `docs/superpowers/verification/unapplied-customer-payments.cjs:76` | `fixture` | 30 | 5/5 | none |

## Next focused finding

Issue [#80 — Simplify batch-location write guard scanner](https://github.com/mfbgull/minierp-flutter/issues/80) is open and linked to this tracker. It targets the highest CRAP test-only finding, `findGatedTableWrites`. No code changes have started. The scanner tests protect inventory write-path invariants, so characterize its parsing behavior before any refactor.

## Working rules

1. Before changing a specific finding, create one focused issue and link it to #35.
2. Add characterization tests and confirm current behavior first.
3. Keep behavior, errors, accounting results, and write order unchanged.
4. Run affected tests and relevant accounting invariants.
5. Re-measure with fresh coverage. Report when extraction moves complexity rather than lowering the total.
6. Keep the Fallow gate `new-only`. Do not change baselines or thresholds to hide findings.
