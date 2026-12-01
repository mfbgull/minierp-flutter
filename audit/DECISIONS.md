# MiniERP: Finalized Seven Decisions

## D13 — Remaining audit implementation (2026-10-18)

- ACCT-006: the user chose to keep current costing and show a clear warning for backdated sales. Full as-of stock allocation is not selected.
- ACCT-008: the user chose to preserve keyless invoice API compatibility and complete migration telemetry, including the deprecated mobile submit endpoint. Mandatory retry keys remain deferred until external consumers can migrate.
- ACCT-009: the user chose to implement accrual expenses, supplier bills, input tax and advances in this audit pass. Reuse existing accounting and advance-payment flows where present.
- PAY-002: the user chose parent-only voiding. A salary-payment void reverses both linked records; a direct child-advance void remains blocked.
- PRET-002: the user delegated the choice. A refund expected from a supplier remains an outstanding credit until an explicit refund receipt is recorded. Expected money must not increase cash.
- CODE-003 security implementation: new passwords require at least 12 Unicode characters and at most 72 UTF-8 bytes (bcrypt's input limit), with no composition rule. Existing passwords are not rotated. Initial administrator creation requires an explicit password meeting the same policy in every environment; existing installations are not reseeded. The assigned system Admin role is authoritative; custom role names cannot confer the admin bypass, and the legacy role string is used only for unassigned legacy users.
- The standing AGENTS.md restriction on historical dummy-data repairs remains in force; this implementation does not authorise live historical corrections.

Decision record for implementation

The following records the seven decisions agreed for the current MiniERP work. The implementation should follow these decisions and preserve existing accounting, inventory, and authorization integrity.

## D1 — Require funds for cash purchases, salary and loans?

**Reference:** ACCT-005, PAY-003

- Yes. Cash purchases, salaries, loan payments and other cash outflows must validate sufficient available funds before posting.
- Record opening cash or owner capital first when those funds genuinely exist.
- Fix the 12 affected fixture suites using one shared helper that seeds opening cash; do not weaken production validation to make tests pass.

## D2 — Block reversals of cash inflows that would overdraw cash?

**Reference:** ACCT-013

- Yes. Reject capital edits/voids and receipt deletions or reversals when they would make the affected cash/bank account negative on a later date.
- Show the message: “Reverse the later spending first.” Identify the affected later transactions where practical.
- Check chronological account balances, not only the current balance. Do not allow unauthorized negative cash balances; bank overdrafts require explicit configuration and an approved limit.
- Preserve posted financial records through an auditable correction or reversal process.

## D3 — Salary overpayment model

**Reference:** PAY-001 / PAY-002

- Post once. Split one payment into a current-month salary row (up to the remaining earned salary) and an employee-advance row for the excess.
- The two rows must total exactly the amount paid, link the advance to its parent, and be voided together.
- Record the excess as an employee advance/receivable; do not recognize it as salary expense a second time.

## D4 — Salary-deduction loan repayments

**Reference:** PAY-004

- Post Dr Cash / Cr account 1300, following the agreed direct-repayment model.
- This assumes account 1300 is the employee-loan receivable account and the salary row has already been posted at gross cash. Confirm the account mapping in the chart of accounts.
- Ensure the combined salary and repayment entries represent the actual net cash paid and the reduction in the employee loan balance.

## D5 — Permissions that guard routes but do not exist

**Reference:** AUTHZ-001 / AUTHZ-004

- Seed all 14 missing permission codes into the permissions table so roles can be granted them through the roles screen. Grant none by default.
- Rename inventory:write to inventory:update and update all references consistently.
- Seed admin:* and owner_equity:* as sensitive permissions.
- Retain the AUTHZ-004 rule: non-admins must not grant permissions they do not themselves possess.

## D6 — Production overhead accounting

**Reference:** PROD-001

- Include production overhead directly attributable to manufacturing in production cost because it affects unit cost.
- Allocate applicable overhead using a consistent, documented method; include it in work-in-progress/finished-goods valuation and recognize it through COGS as the products are sold.
- General administrative expenses not attributable to production remain period expenses. Do not expense the same overhead twice.
- Allocate joint costs between mustard oil and mustard cake using relative sales value, and keep production records, inventory valuation, the general ledger and COGS consistent.
- Clarified during Phase 1: overhead amounts entered on production records are not recorded separately as expenses. Production must record their accounting offset rather than assuming an existing expense to absorb.
- Production overhead accrues as unpaid overhead payable until settlement; entering production does not imply cash payment.
- The user explicitly approved correcting PROD-001O: remove its separate expense posting, retain the expected 950 profit, and add assertions that production records overhead exactly once.

## D7 — Back up uploads and allow damaged-stock write-offs?

**Reference:** Backup / inventory write-off

- Yes. Include server/uploads/ alongside each corresponding database backup, with a clear association between the database snapshot and uploaded files.
- Yes. Allow damaged-stock write-offs through the existing write-off flow, requiring a reason code and an auditable record.
- Use account 7201 if it is the correct existing write-off expense account; otherwise, define a dedicated account such as 7202 after checking the chart of accounts.

**Implementation note:** The business decisions above are finalized. Verify account mappings and existing-code dependencies before implementation; do not silently change the agreed accounting behavior.

---

## D8 — Remaining audit findings (user, Phase 3 triage)

**Reference:** AUTHZ-001, D7 / WO-002, D6, and the untested source-review findings

- **AUTHZ-001 grants.** The dormant `seedDefaultPermissions` block that granted `reports:create` to
  the Manager role is removed. D5's "grant none by default" stands for every non-Admin role.
- **AUTHZ-001 sensitivity.** `admin:*` and `owner_equity:*` are marked sensitive by their
  description text only. No `is_sensitive` column and no new enforcement are added.
- **Overhead payable.** Account `2200 Accrued Production Overhead`
  (`text_code = production_overhead_payable`) is confirmed as the liability for unpaid production
  overhead. GL 2000 stays reserved for the supplier ledger.
- **D6 joint costs.** Production is extended to multiple output items so joint costs between
  mustard oil and mustard cake are allocated by relative sales value. Schema, API and Flutter
  changes are all in scope.
- **D7 backups.** `server/uploads/` is included in backups, so a restore recovers employee
  document files. The nightly database-only backup is no longer sufficient on its own.
- **WO-002.** A damaged-stock disposition and write-off is added, using the existing
  `7202 Damaged Goods Loss` account and the existing `DAMAGED` system warehouse. No new account
  and no new warehouse are required.
- **Next scope.** ACCT-006 / ACCT-007 / ACCT-008 (date, tax and discount bounds) are addressed
  before CODE-002/003/004, PRET-002, ACCT-013 and PAY-002.

---

## D9 — Two items raised during Phase 3 implementation (not guessed)

**Reference:** ACCT-006 (third sub-item), ACCT-008

- **ACCT-006 backdated sales.** Rejecting an invoice dated before the item's first
  purchase was implemented and tested, then **removed**. 16 tests across
  `expiredStockSaleBlocking`, `paymentEditReposting` and `arPartialReturn` purchase
  stock and then invoice it at an earlier date — an established, deliberate pattern in
  this codebase. A hard 400 broke all three suites. The other two sub-3 items
  (non-calendar dates, implausibly far-future dates) shipped and are green.
  **Needed:** should a sale dated before the item's first receipt be blocked outright,
  allowed with a warning, or left unrestricted? The stock allocator already refuses to
  oversell *current* sellable stock, so the practical risk is limited to backdated
  COGS reporting.

- **ACCT-008 duplicate submissions.** `Idempotency-Key` handling exists and replays
  correctly, but only when the client sends the header. Making it mandatory would break
  the Flutter client (CODE-004); a server-side dedupe heuristic would reject two
  genuinely identical invoices, which are legitimate. **Needed:** either mandate the key
  on all invoice writes (with a client change), or accept no-key duplicates as-is.

---

## D10 — D6 completed on the Flutter client, plus one defect it exposed

**Reference:** D6 / D8 (joint production, "Schema, API and Flutter changes are all in scope")

- **Flutter entry UI.** The record-production dialog keeps its dedicated primary output
  item + quantity fields, and gains repeatable *additional output* lines. With no extra
  line the payload stays the legacy `output_item_id` / `output_quantity` shape, so
  existing single-product productions are byte-for-byte unchanged. With any extra line it
  switches to `outputs: [...]`, primary first — the server validates the BOM's finished
  item against the **first** line, so the primary must stay first.
- **Client guards mirror the server's** (`productionController.ts`): duplicate output
  items and an item that is both output and input are blocked before the round trip. A
  half-filled extra row (item picked, no quantity) is blocked rather than posted as zero.
- **Preview only.** The form previews the relative-sales-value split via a pure
  `allocateJointCost` that mirrors the server's rule (relative sales value, quantity
  fallback when nothing is priced, last line absorbs the rounding remainder). The server
  recomputes the actuals inside its transaction; nothing client-side is trusted.
- **Cost-per-unit tile.** For a joint run the preview's per-unit figure now spreads the
  batch cost over **all** output units, not the primary's quantity alone — the old
  divisor contradicted the allocation table directly beneath it (it showed 150/unit for
  the oil while the table showed the oil's real 100/unit). Single-output behaviour is
  unchanged; both cases are pinned by widget tests.
- **Defect found while wiring this up — fixed.** `recordProduction` applied the request's
  single `expiry_date` to **every** output batch. The boot-time expiry sweep
  (`boot/expiryDetection.ts`) selects batches on `expiry_date < today` alone, with no
  `items.has_expiry` gate — so a joint production would later move a non-expiry
  co-product (mustard cake) to the EXPIRED warehouse. Expiry is now stamped only on
  outputs whose item actually tracks expiry. Regression test:
  `auditRegression9` "stamps the expiry date only on outputs that track expiry".
  Note this is production-specific: purchases set expiry per line, which is user intent.

---

## D11 — D6 post-review: two corrections to D10

**Reference:** D6 verification pass (joint-production cost preview + batch-expiry audit)

D10's two conclusions below were reasoned but not yet verified end to end. Both are
now superseded. Neither changes a server accounting or allocation rule.

- **D10 "cost-per-unit tile" is corrected.** D10 fixed the divisor from *the primary's
  quantity* to *all output units*, which removed one contradiction but introduced a worse
  one: a joint run can mix units of measure, so `totalCost / Σ quantities` is neither
  co-product's unit cost. Measured case — 10 Litre of oil + 50 kg of cake, pool 1,000:
  the tile showed **16.67** while the allocation table beneath it correctly showed oil at
  **100.00** and cake at **0.00**. The tile is now omitted for multi-output runs and the
  allocation table is the sole source of a per-unit figure. Single-output runs are
  unchanged. The allocation **rule** (relative sales value, quantity fallback, last line
  absorbs the remainder) is untouched on both client and server.
- **D10 "purchases set expiry per line, which is user intent" is rejected.** The guard was
  applied to production only, leaving purchase, goods receipt and the batch PATCH endpoint
  free to stamp an expiry date on an item with `has_expiry = 0`. That is not harmless user
  intent, because the sweep's own gate is `has_expiry`: the stray date sits inert until
  someone switches expiry tracking on for that item, at which point **every** such
  historical batch becomes sweep-eligible and is relocated to the EXPIRED warehouse in a
  single boot. `expiryDetection.test.ts` already demonstrates that flip. Until then the
  batches also surface on the expiry report as goods that never expire.
  The invariant now lives in one place — `ItemModel.batchExpiryDate` — and every batch
  write routes through it. A missing item row counts as "does not track expiry" so the
  sweep's LEFT JOIN still surfaces such batches loudly instead of dropping them.
  This is the "fix the source, not the symptom" rule: D10 guarded one caller while three
  others still produced the bad data.

---

## D12 — Two calls that need the user, not a guess (ACCT-006, ACCT-008)

**Reference:** ACCT-006 sub-item 3, ACCT-008 mandatory enforcement

### ACCT-008 — mandatory `Idempotency-Key` on invoice writes

The original finding is **out of date**. Idempotency is already implemented end to end
and locked by 50+ tests (client key per body, claim inside the create transaction,
409 on payload conflict, concurrent-same-key creates one invoice). The open question is
only whether to make the header **mandatory**.

- **In favour now:** every in-repo client (Flutter desktop, POS) already sends it.
- **Blocker:** `/api/mobile-invoices/*` is deprecated but retained for compatibility and
  is consumed by a mobile app **that is not in this repository**. Whether that app sends
  the key cannot be verified from here, so making the header mandatory would break an
  external consumer we cannot see or test.

**Recommendation: staged enforcement.** Release 1 — server logs a warning on any
keyless invoice write and reports the count. Release 2 — reject with 400 once the mobile
consumer is confirmed migrated or the mobile API is retired. A server-side dedupe
heuristic was rejected: two genuinely identical invoices are legitimate and cannot be
distinguished from a retry by content alone.

### ACCT-006 — backdated sales cannot be fixed as a validation rule

Sub-item 3 (reject a sale dated before the item's first purchase) was implemented and
removed because it broke 16 tests. The probe shows the deeper reason it should not simply
be re-added:

- `StockMovement.consumeFromOldestBatches` takes **no date parameter**. Allocation reads
  current `stock_balances` and current batches. A backdated invoice therefore consumes
  goods that had not been received yet, and books them to a date when they did not exist.
- The FEFO expiry filter compares against `date('now')`, not the invoice date, so a
  backdated sale of goods that were **valid at the time** is rejected as expired today.
- `documentDate` sets no lower bound, so `1999-01-01` is accepted and auto-creates a
  1999-01 accounting period.
- Closed periods are correctly enforced (409 through `postEntry`) — that part is sound.

A correct fix is an **as-of-time allocation**: thread the document date into
`consumeFromOldestBatches`, filter `received_date <= asOf` and `expiry_date >= asOf`, and
price COGS from the batches that existed then. That changes historical costing, so it is a
product call, not a bug fix. It also needs a decision on whether `stock_balances` becomes
a time series or whether as-of stock is reconstructed from `stock_movements`.

**Recommendation:** do not implement until the user chooses. Option (b) — allow with a
clear warning and leave costing as-is — preserves today's behaviour and costs nothing;
option (a) — full as-of allocation — is correct but is an accounting-model change with a
performance and migration cost.
## D13 — Dead-code cleanup: what was removed, what was kept, and why

Recorded 2026-10-20. `npx fallow` reported 318 dead-code findings at the repo root. Every
finding was verified one by one against the tracked tree, the live SQLite database and the CI
config before anything was changed; see `audit/fallow-verification-2026-10-20.md` for the
per-finding evidence.

**What was removed (all confirmed dead):**

- 14 files: 8 stale copies of `auditRegression*.test.ts` under `audit/tests/` (broken import
  paths, and they encoded *superseded* designs — the pre-D3 salary split, the pre-D6 overhead
  rule, the pre-D5 supplier rule — all superseded by the live `server/src/__tests__/` copies),
  4 orphan CSS files under `styles/` (Flutter does not consume CSS), 2 orphan scripts with zero
  references.
- 12 exports, 22 type exports, 23 class members, and 7 further types that became dead as a
  consequence of the earlier removals.
- `PaymentModel.generatePaymentNo` — the superseded, non-atomic twin of the live
  `InvoiceModel.generatePaymentNoAtomic`. Leaving both in place was a live duplicate-payment_no
  hazard, not just clutter.

**What was kept, and why:**

- **The 28 unused `ActionType` enum members** (PO_*, GRN_*, SO_*, WO_*, POS_*, REPORT_*,
  DATA_*, MATERIAL_CONSUME, INVOICE_POST, DEBUG). They are the canonical vocabulary for the
  `activity_log.action` column. `activity_log` currently holds 24 distinct action values and
  **14 rows carry the value `INVOICE_RETURN`**, which no current code path emits — so the
  vocabulary is the only record of what historical rows mean. Several members' *string values*
  are also load-bearing in SQL literals elsewhere (`'SO_CANCEL'`,
  `'INVOICE_RETURN'` in `models/Dashboard.ts` and `controllers/invoiceController.ts`), where they
  mean `reference_doctype`/`reference_type` rather than `action` — a name collision across
  domains, not a use of the enum member. Deleting the members would remove the vocabulary
  without removing the strings, and would make a future re-typing of the string more likely to
  drift. The `unused-enum-members` rule is therefore set to `warn`: still reported, never
  gating. **Wiring the unwired modules to log activity (purchasing, work orders, POS) is a
  product decision that is still open** — it is not guessed here.
- **The inbound half of `services/inventoryEffectiveDate.ts`.** `assertInboundDateNotRetroactive`
  is live: it is called by `models/Purchase.ts` and `models/PurchaseOrder.ts` and it implements
  the FIFO-reorder rule. The outbound half (`assertInventoryDateNotRetroactive`,
  `assertOutboundDateNotRetroactive`, `assertLinesNotRetroactive`) was written in `e43f7df8`
  with two dangling imports and **never had a call site**; the outbound rule ended up enforced
  in the consumption path instead, by the `asOf` filter in
  `StockMovement.consumeFromOldestBatches`. The module was scoped down to its live surface and
  the rationale moved to `docs/INVENTORY-EFFECTIVE-DATES.md` so it is not lost.
  The outbound rule was **not** newly wired, because that would change which transactions are
  rejected and 16 tests legitimately purchase stock and then invoice it with a historical date
  (D9, D12).

**Two duplicate-type families were resolved by name, not by deletion:**

- `PaymentAllocation` existed twice with entirely different shapes — a persisted row
  (`id`, `payment_id`, `invoice_id`, `invoice_no`, `amount`) in `models/Payment.ts` and a
  command input (`invoiceId`, `amount`) in `services/paymentRecordingTypes.ts`. The model copy
  is now `PaymentAllocationRow`, matching the `SupplierPaymentAllocation` naming already used in
  the same file.
- `Invoice`, `CreateInvoiceDTO`, `Quotation` and `SalesOrder` each existed in both
  `types/index.ts` and the corresponding model file, with **different shapes**. The
  `types/index.ts` copies are the ones imported across modules; the model-local copies are
  internal only, so the model copies are no longer exported. Which shape is correct is a
  separate question — the two have drifted, and the drift was not resolved here because
  choosing one is a behaviour change, not a cleanup.

**Two fallow rules are demoted to `warn`, with the reason recorded in `.fallowrc.json`:**

- `unused-class-members` — fallow cannot resolve the owning class when a file uses
  `export default <ClassName>;` (it attributes members to a pseudo-class literally named
  `"default"`), and it does not track static-method calls at all. Of 64 findings, 23 were real
  dead code and were removed; the 35 that remain are all live methods that fallow cannot see.
- `unused-enum-members` — see above.

**One unresolved-import finding is suppressed, not fixed:** `web/index.html` imports
`./flutter_bootstrap.js`, which Flutter generates into `web/` at build time.

**Circular dependencies were fixed at the root, not suppressed.** All four cycles ran
`config/database.ts → migrations/* → models/services → config/database.ts`. The seven one-time
backfill runners are now `require`d lazily inside `applyPendingMigrations()`, so the require
graph is acyclic. The backfills still run in the same order, in the same transaction
boundaries, and by then `config/database.ts` is fully loaded.

## D14 — How the dead-code and complexity gates are enforced

Recorded 2026-10-20, after the `fallow` verification and cleanup in
`audit/fallow-verification-2026-10-20.md`.

**The problem.** `fallow` reported 275 dead-code findings and 221 health findings. A gate that
fails on the whole legacy backlog is a gate nobody keeps green, so it would have been switched off
within a week. The choice was between hiding the findings and baselining them.

**Decision — baseline the backlog, gate on what is new.**

- `audit/fallow-baselines/{dead-code,health,dupes}.json` are committed snapshots of the findings
  that are known and accepted today.
- `.fallowrc.json` sets `audit.gate: "new-only"` and points the three baseline paths at them, so
  `fallow audit` fails only on findings that are **new** relative to the base ref.
- `.github/workflows/ci.yml` gains a `fallow` job; `scripts/check.sh` gains the matching
  `server: fallow` step. Both were changed together, because `scripts/check.sh` states that its
  commands must stay byte-identical to CI's — a local check that passes while CI fails teaches
  you to ignore the result. The analyzer version is pinned (`fallow@3.34.1`) because the baselines
  are only comparable against the analyzer that produced them.

**Why not suppression comments.** The dead-code findings that were false positives came from one
root cause: fallow cannot trace property access on a default-imported module namespace, so every
`export default { handler }` route module looked like dead code. That was fixed in the code, not
suppressed — the redundant named exports were removed and the modules now export only what they
are consumed through.

**Why the complexity thresholds were not raised.** The 137 CRAP-only findings were computed from
fallow's *estimated* coverage model, which is a guess. `health.coverage` now points at real
Istanbul coverage (`server/coverage/coverage-final.json`, 66.77% statements), so CRAP is measured
rather than assumed. The 84 findings that exceeded a real structural threshold were refactored
where the fix was mechanical — 22 functions, behaviour-preserving, each verified against its own
test suite. The remaining 75 are baselined, not hidden, and CI now blocks them from growing.

**The `unused-enum-members` and `unused-class-members` rules are demoted to `warn`.** Both rules
produce false positives in this codebase for a reason that is structural, not incidental:
`unused-class-members` cannot resolve the owning class when a file uses
`export default <ClassName>;` (it attributes members to a pseudo-class literally named `default`),
and it does not track static-method calls at all — 22 of its 25 `AccountingService` findings were
live methods. `unused-enum-members` flags `ActionType` members that are the canonical vocabulary
for the `activity_log.action` column: `activity_log` holds 24 distinct action values and **14 rows
carry `INVOICE_RETURN`, which no current code path emits**, so the enum is the only record of what
those historical rows mean. Both rules stay visible in the report; they just do not gate CI.

**The 28 `ActionType` members are kept, not deleted.** Deleting them is a product decision, not a
cleanup: they describe purchasing, work orders, POS and reporting activity that exists in the
product but does not log yet. `audit/FINDINGS-STATUS.md` already carries ACCT-006 as an open
blocker; the enum members are its cheapest possible marker.

**Still open, deliberately.** The `types/index.ts` vs model type drift for `Invoice`,
`CreateInvoiceDTO`, `Quotation` and `SalesOrder` is unresolved: two shapes still exist for each
name. Choosing one changes behaviour, so it is a decision, not a cleanup. `PaymentAllocation` was
resolved by renaming the model-side copy to `PaymentAllocationRow`, because the two were
genuinely unrelated types (a persisted row vs a command input) sharing one name.

## D15 — Later settlement of liabilities from closed periods (2026-10-25)

**Status: APPROVED 2026-10-26 by Gull in the remediation chat. Implementation verification in progress.**

Permit a new settlement dated in a later open period for an outstanding liability
recorded in a closed period. Preserve the original closed-period accrual journal.
The new payment debits the liability and credits the actual tender account in its
own open period. It must not precede the source, exceed the outstanding liability,
or bypass payment-period closure. Source edits and source voids remain protected.
See [current remediation status](accounting-audit/remediation/STATUS.md).

Historical decision context follows:

The isolated audit reproduces F-023: a recorded credit expense and supplier bill dated
in a closed period both reject a new payment dated in a later open period with409.
Existing policy approves accrual expenses/bills and protects closed-period entries,
but does not explicitly decide whether that also freezes all future settlement of
their outstanding liabilities.

Decision required: permit a new open-period settlement that debits the liability and
credits cash while preserving the original closed journal, or deliberately prohibit
that workflow and disclose the restriction before period closure. Ordinary accrual
settlement favors the first option; this audit does not select or implement it.

Evidence and exact requests: [F-023](accounting-audit/findings/F-023/finding.md).

## D16 — Distribution: every artifact is a self-contained application (2026-10-28)

**Status: APPROVED 2026-10-28 by Gull.**

The published installers previously packaged only the Flutter client; the
backend had to be installed separately and was published as a `server.zip`
that only worked with a user-installed Node.js. All six release artifacts now
carry the client, the compiled server, its production dependencies and a
pinned Node runtime. The client starts and stops the server itself.

- **macOS:** publish two DMGs, `macos-arm64` and `macos-x64`. The app bundle is
  notarized by a follow-up release once an Apple Developer ID exists; this
  release is ad-hoc signed, so the first launch is right-click → Open.
- **Windows:** per-user install without administrator rights, under
  `%LOCALAPPDATA%\Programs\MiniERP`. Uninstall keeps the database in
  `%LOCALAPPDATA%\MiniERP\data`.
- **First run:** the user chooses the administrator password (12+ characters)
  on a setup screen before the server starts. The password is passed only
  through the process environment and never written to disk.
- **Networking:** the bundled server binds an ephemeral loopback port, not the
  fixed 3011, so two OS users cannot attach to each other's database. A shared
  LAN server remains a separate, manual deployment.

Release assets are exactly: Linux `.deb`, AppImage, `.run`, Windows `.exe`,
macOS arm64 DMG and macOS x64 DMG.

## D17 — Company management and company reports (2026-10-30)

**Status: APPROVED by Gull for implementation.**

Companies are maintained as name-only records with a stable ID. The accepted
scope is:

- A company can be created inline from the product form without losing product
  edits. Company creation persists immediately; cancelling the product form
  does not delete the company.
- The Manage Companies dialog supports search, paging, active/archived/all
  filtering, rename, delete of unused companies, archive of assigned companies,
  and restore.
- Company details show Products and Suppliers. A supplier row is the union of a
  manual link and purchase history. The two facts stay separate: unlinking
  removes only the manual association.
- The Company Report provides Stock, Sales and Purchases views. Stock is
  explicitly current stock and ignores the date range. Sales and Purchases use
  inclusive business dates and show gross, returns and net values separately.
- Reports classify transactions by the product's current company assignment.
  No historical company snapshot is introduced, and no transaction amount is
  rewritten.

Related implementation rules:

- Deleting a company that any product references is rejected with a 409 that
  asks for archive instead.
- Archived companies remain selectable in historical reports by stable ID.
- Quantities are grouped by unit of measure. Reports never add quantities from
  different units.
- Supplier purchase history comes from valid posted purchasing records, not
  from remaining stock batches.

## D18 — Customer and supplier noncash balance adjustment (2026-11-07)

**Status: APPROVED by Gull in the implementation request, 2026-11-07.**

One person or business can be both a customer and a supplier. The accepted
scope is:

- A lightweight Party holds the shared identity. One Party has at most one
  customer profile and one supplier profile. Existing customer and supplier
  IDs, documents, terms, contacts and accounting history are unchanged.
- Linking is explicit and never automatic. The user must confirm that both
  profiles represent the same person or business. Names, phone numbers and
  email addresses are never used to infer identity. Linking creates no
  accounting entry.
- An adjustment is explicit and noncash. It settles selected outstanding sales
  invoices against selected recognized supplier liabilities. It never creates
  an automatic match, automatic netting, cross-Party settlement or foreign
  exchange settlement.
- Only accrued liabilities qualify: posted direct purchases, recognized
  purchase-order receipts and supplier bills. An unreceived purchase order is
  not a liability. Opening balances, store credit, supplier advances and
  expected refunds are excluded from document adjustment and shown separately.
- The adjustment debits the payable control account resolved from the actual
  source journal and credits the receivable control account. It does not change
  cash, bank, revenue, purchases, tax, inventory, cost of goods sold or profit.
- Posted adjustments are immutable. Correction requires reversal and a new
  adjustment. Reversal preserves the original records, appends opposite
  subledger entries, voids the canonical journal and recalculates both roles.
- Active adjustments block cancellation or voiding of their source documents.
  A later customer receipt does not block reversal. A noncash adjustment never
  increases refundable cash.
- Posting requires an open accounting period and an idempotency key. The
  adjustment cannot precede a selected source document. Liabilities from a
  closed period can be settled in a later open period under D15.
- Formal receivable and payable reports stay separate. The Party overview
  supplies the net position.

Related implementation rules:

- Every allocation is positive, unique and no larger than the selected
  document's remaining eligible balance. Both allocation totals equal the
  adjustment amount in normalized minor units.
- Limits are rechecked inside the write transaction, so competing payments
  cannot settle the same balance.
- The shared guard `assertNoPartyAdjustment` protects every source cancellation
  and void entry point.
- Only the Admin role receives the new Party and adjustment permissions
  automatically.

## D19 — Four audit findings decided by Gull (2026-11-13)

**Reference:** ACCT-006 sub-item 3, ACCT-008, PRET-002, ACCT-013

Decisions taken in a design session on 2026-11-13. Implementation order:
ACCT-013 (guard) → PRET-002 (refund receipts build on the guard) →
ACCT-006 (backdated warning) → ACCT-008 (key mandate).

### ACCT-006 — backdated sales: allow with warning

A sale dated before the item's first purchase receipt is accepted, with these
durable parts:

- The 201 response carries a `warnings` array naming the backdate.
- The invoice stores a `backdated_before_receipt` flag so the population is
  queryable.
- A "Backdated sales" exception report lists them (`GET /invoices/backdated`).
- Period protection stays a hard block: a backdated sale dated inside a
  closed period is still refused with 409 by the existing primitive.
- Costing stays as-is (D12 option (b)); as-of stock allocation is not
  selected. The stock allocator's refusal to oversell current sellable stock
  remains the real guard.

**Implementation record (2026-11-13).** Migration
`add-backdated-invoice-flag.sql` adds `invoices.backdated_before_receipt
INTEGER NOT NULL DEFAULT 0`. `StockMovement.consumeForSale` wraps the invoice
consumption path: before any consumption it checks the named D19 case —
every remaining batch received after the sale date, current sellable stock
covering the quantity, later stock already sellable (expiry-wise) on the
sale date — and consumes those later batches at their recorded cost
(`preReceiptFallback`), batch-linked, with the flag set and the warning
returned. Refusals stay hard for: oversell of current sellable stock,
stock already expired on the sale date, insufficient as-of stock, blocked
locations, and closed periods (409). Under `feature_batch_locations`, sales
of batches that have no `batch_stock_by_location` rows (API purchases
predate the location layer) now consume batch-level with the legacy rules
instead of the NULL-batch standard-cost fallback, which removes an
invariant-H drift when `standard_cost` differs from the batch cost.
`GET /api/invoices/backdated` (invoices:read) lists flagged invoices.
Red-first: 5 of 6 cases failed before the fix; POS and mobile invoice paths
flow through the same service and inherit the behavior. The invoice
amendment (update) path keeps the strict as-of allocator: an existing
invoice cannot be edited into the backdated state — void and recreate
(which flags and warns) is the supported route.

### ACCT-008 — Idempotency-Key: mandatory on canonical financial writes

History (so the attribution is checkable): the original finding is duplicate
submission without a key. D13 (2026-10-18) preserved keyless compatibility and
deferred mandatory keys. D12 recorded that idempotency is already implemented
to end (claim inside the create transaction, 409 on payload conflict,
concurrent same-key creates one invoice; 50+ tests), that every in-repo client
(Flutter desktop, POS) already sends the key, and that Release 1 keyless-warning
telemetry is live. The only blanket-mandate blocker is the deprecated
`/api/mobile-invoices/*` route, consumed by a mobile app not in this repo.

Decision (source: this design discussion with Gull, 2026-11-13, synthesized
with D12's staged plan):

- The `Idempotency-Key` header becomes mandatory — 400 when missing — on the
  canonical financial write endpoints: invoices, payments, receipts, refunds,
  returns.
- `/api/mobile-invoices/*` stays keyless-compatible until the external app
  migrates or the route is retired (D13's compatibility promise stands).
- Existing replay and conflict semantics stay as implemented and tested (D12).
- Flutter: one UUID per user action, reused on every retry of that action; a
  new action gets a new key (`core/utils/idempotency_key.dart` pattern,
  extended to any endpoint that does not yet send it).

**Implementation record (2026-11-14).** The mandate is enforced on six write
sites, through one shared helper, `startRequiredIdempotentRequest` in
`server/src/utils/idempotency.ts`. A missing header returns 400 with the
constant message `Idempotency-Key header is required for this operation`.

The six sites and their scopes:

| Write | Controller | Scope |
|---|---|---|
| Invoice create | `invoiceController.createInvoice` | `invoices.create` |
| Invoice return | `invoiceController` INVOICE_RETURN | `invoices.return` |
| Return settlement | `invoiceReturnController` INVOICE_RETURN_SETTLE | `invoices.return` |
| Customer + allocation payments | `paymentsController.readIdempotencyKey` | `payments.customer`, `payments.allocate` |
| Purchase-order goods receipt | `purchaseOrderController` PURCHASE_ORDER_RECEIPT | `purchase_orders.receipt` |

`/api/mobile-invoices/*` stays keyless (D13). Two ordering notes: the mandate
check precedes entity existence checks, so a keyless request to a nonexistent
invoice returns 400, not 404; and the customer-payment endpoint keeps its
requirement of at least one `invoice_allocations` entry. Supplier refunds and
claims were already mandatory from PRET-002.

Out of scope in this pass (they keep the optional `startIdempotentRequest`):
expenses, owner capital/withdrawals, employee salary pay, and the direct
purchase record. They are not in the decision's endpoint list.

**Widened (2026-11-14, on Gull's instruction).** The four writes above are
now mandatory too. All four already had idempotent implementations; only the
missing-key path changed, from an unprotected proceed to 400. Owner capital,
owner withdrawals and salary pay switched to `startRequiredIdempotentRequest`;
expenses and the direct purchase record shared one message constant,
`IDEMPOTENCY_KEY_REQUIRED_MESSAGE`. The mandate now covers ten write sites.
The blast radius was 30 suites / 45 keyless fixtures, patched as before; the
shared `purchaseStock` and `purchaseWithNamedSupplier` test helpers now send a
key, which covers a further ~40 suites that seed stock through them.

Every in-repo client already sends a key on all six writes: the Flutter
repositories expose an optional `idempotencyKey` and every feature dialog
passes one derived from the request body (`IdempotencyKeyCache.keyFor`).
Red-first: `idempotencyMandate.test.ts` failed 7 of 8 cases before the
change. The blast radius was 26 test suites whose fixtures posted keyless
payloads; they were updated to send keys, and three suites that pinned the old
keyless-compatible contract (`invoiceIdempotency`, `invoiceMigrationTelemetry`,
`clientValidationStatus`) were rewritten to the D19 contract.

**Staged rollout (2026-11-14).** The mandate is enforced in stages. Stage 1
(`POST /api/pos/sale`) observes only: a keyless call is accepted and logged by
`logKeylessIdempotentWrite` (the existing Release 1 telemetry, D12). Stages 2–5
are mandatory (400 keyless, replay on retry): purchase returns, production runs,
supplier bills/prepayments (was optional → required), and inventory
write-offs/transfers. Three writes are left keyless **by design** because they
are already idempotent by state — no key adds safety: `POST
/api/accounting/periods/:id/close` (second close returns `alreadyClosed: true`),
`POST /api/physical-counts/:id/complete` (second complete throws "Cannot complete
Completed session"), and `POST /api/physical-counts/:id/items` (set-based upsert
by `(count_id, item_id)`). `/api/mobile-invoices/*` stays keyless (D13).

**POS stage 2 exit criteria (not yet triggered).** Move `POST /api/pos/sale`
from observational to mandatory only when all three hold:

1. **Telemetry is quiet.** The `logKeylessIdempotentWrite` counter for scope
   `pos.sale` reads zero keyless calls for 30 consecutive days of production use.
2. **Old-client check.** No deployed client build predates the POS key is still
   in use. The in-repo POS and Flutter desktop already send a rotating key, so a
   nonzero counter means an out-of-repo or stale build. Confirm with the version
   header those builds send before enforcing.
3. **Replay is proven.** A test proves a retried POS sale with the same key posts
   exactly one sale and returns the original on replay. This is the safety the
   mandate buys; without it, enforcement only creates a 400 wall.

**POS stage 3 (retire the observation).** After stage 2 is stable, delete the
`logKeylessIdempotentWrite` call for `pos.sale` and its telemetry counter once it
has read zero for a full quarter, or when the same finding is closed for every
other write. Record the removal in this section, not silently.

### Client version header and release order (2026-11-14)

**Decision.** The desktop client sends `X-Client-Version` on every request
(`lib/core/app_version.dart`, wired in `ApiClient._baseOptions`). The server
logs it and warns when the build is below `MIN_CLIENT_VERSION`
(`server/src/middleware/clientVersion.ts`). The check is **warn only** — the
server never rejects on version, so an old build degrades to a log line and
an `X-Min-Client-Version` response header rather than a lockout.

**Release order.** The client release ships **before or with** the server
mandate. A desktop build that predates the ACCT-008 key expansion sends no
`Idempotency-Key` on the newly mandated writes and would 400. Shipping the
client first removes that window; the version header makes any straggler
visible in the logs, which is POS stage-2 criterion 2.

**Why warn, not block.** The mandate exists to stop duplicate financial
writes, not to break installed clients. A hard version gate would turn a
missing header into a total outage. The `X-Min-Client-Version` header lets a
future UI nudge the user to update without a server-side rejection.

### `/api/mobile-invoices/*` — keyless, observed only

**Decision.** This surface stays keyless (D13's promise; the app is not in
this repo). A keyless submit is **observed** through
`logKeylessIdempotentWrite` (scope `mobile_invoice_create`), the same Release 1
telemetry the POS stage-1 path uses. That is the evidence needed before any
future mandatory-key call.

**A natural-key duplicate guard was tried and removed (2026-11-14).** The
first attempt matched `(customer_id, invoice_date, computed total)` inside a
2-minute window and replayed the original with `X-Idempotent-Replay:
natural-key`. It broke two existing contracts in the full suite:

- `invoiceIdempotency.test.ts` — a keyed create followed by a **keyless**
  create with the same body must make a **second** invoice. The guard replayed
the first.
- `mobileInvoiceCancelStock.test.ts` — two same-shape submits in one test are
  two real sales; the guard suppressed the second and left stock unchanged.

The pair `(customer, date, total)` cannot tell a timeout retry from a
legitimate second invoice. Without a key or a client-supplied request id,
any such rule either double-creates (no guard) or drops real sales (guard).
The guard was removed. `clientVersionObservation.test.ts` now pins the
correct contract: a keyless repeat makes a second invoice, and a keyed +
keyless pair with the same body makes two.

### PRET-002 — supplier refunds: one claim object, expected → received

- **Entry points.** The purchase-return flow is primary: when a return is
  finished, the user chooses how the supplier settles — reduce payable (credit
  note applied against open bills) or expect cash refund (creates a claim).
  A standalone "record refund claim" action covers no-return cases
  (overpayment, cancelled advance, supplier error). Both paths create the same
  underlying record. If the supplier has open payables, the credit offsets
  them first; a cash claim arises only for the excess or by explicit choice.
- **No `EXPECTED_REFUND` ledger type.** An expected refund is a negative
  payable that already exists once the return posts its `CREDIT_NOTE`; a
  second entry would double-count. The ledger sees only: `CREDIT_NOTE` on the
  return (existing) and a new `REFUND_RECEIPT` on receipt, which also posts
  Dr Cash/Bank, Cr Supplier.
- **Claim record.** `supplier_refund_claims`: `return_id` (nullable),
  `supplier_id`, `amount`, `received_amount`, `status` (EXPECTED, PARTIAL,
  RECEIVED, CANCELLED). Intent and status live here, separate from the
  ledger.
- **Allocations.** `refund_receipt_allocations` (`receipt_id`, `claim_id`,
  `amount`) makes partial and multiple receipts work and closes the
  claim↔receipt loop.
- **Cash invariant (tested).** Cash and bank accounts change only on
  `REFUND_RECEIPT`. Cash-flow and cash-position reports never read the claims
  table; expected refunds surface as a separate "refunds due" figure.
- **Short-pays.** An explicit write-off with a mandatory reason, posted to a
  purchase-adjustments account. Role rule: write-offs above Rs 1,000 require
  owner or manager; at or below that threshold, any user with the
  supplier-refund permission may record one. No approval workflow beyond the
  role rule.
- **Excess receipts.** Rejected by default. An explicit "treat excess as
  advance" action may post the excess as a supplier advance; never silent.
- **Payment methods.** Cash and bank transfer, with a payment-method field on
  the receipt, mirroring the existing supplier-payment flow. No cheque
  clearing for now.
- **Edge cases.** Partial receipt → claim PARTIAL with remaining balance.
  Cancelling/reversing a return is allowed only while its claim has no
  receipts; otherwise the receipt must be reversed first. Reversing a receipt
  returns the claim to EXPECTED or PARTIAL and posts its own ledger and
  journal reversal.
- **Idempotency-Key on refund receipts (decided 2026-11-14).** Mandatory,
  like every other keyed financial write under D19. A receipt creates cash, so
  a lost response followed by a retry must replay, not pay twice. This was
  recommended in the design discussion, and `f31c511e` already implements it:
  `POST /supplier-refunds` and `POST /supplier-refunds/claims` return 400 with
  `IDEMPOTENCY_KEY_REQUIRED_MESSAGE` when the header is absent.
  Client side verified 2026-11-14: `supplier_refund_dialog.dart` sends a key
  from `IdempotencyKeyCache.keyFor`, derived from the request body, so an
  unchanged retry reuses it. All ten mandate sites send a key; a Flutter
  caller sweep found no keyless caller.
- **UI.** Single workflow, not tabs: a claim list with status chips (Expected,
  Partial, Received) and a default open-items filter; a "Record receipt"
  action prefilled with the remaining amount plus an account picker; a
  "Refunds due" badge on the supplier page and owner dashboard, shown outside
  the cash total.

**Implementation record (2026-11-12).** Landed as designed, with three
refinements:
1. **Excess receipts ride one entry, not a prepayment.** "Treat excess as
   advance" books a single receipt entry at the full amount (Dr cash / Cr AP);
   the claim absorbs only its remaining room and the overage stays as supplier
   credit on the supplier's account. A separate 1330 prepayment was rejected
   during testing: it would have recorded a cash OUT for money the supplier
   handed over. Allocations are capped at `claim_remaining`.
2. **Write-off ledger mirror.** The write-off posts Dr 7300 / Cr AP **plus** a
   `REFUND_CLAIM_WRITE_OFF` supplier-ledger entry (debit) so GL AP and the
   supplier subledger stay aligned (invariant G). Owner-only above Rs 1,000 is
   mapped to role `admin` (schema has admin/user only).
3. **Claim cancel guard by allocations, not status.** Cancelling refuses when
   live receipts are allocated; a RECEIVED claim with no allocations (legacy
   backfill shape) can still be cancelled with its return.

Ledger type is `REFUND_RECEIPT` (GL) with `REFUND_RECEIPT_VOID` reversals;
legacy pre-claim rows post as `SUPPLIER_REFUND` and cascade on return void.
`POST /supplier-refunds`, claim create and write-off ship with mandatory
`Idempotency-Key` (ACCT-008). Tests: `supplierRefundClaims.test.ts` (10),
updated `supplierRefund.test.ts`, `idempotencyRound2.test.ts`.

### ACCT-013 — chronological cash guard on supplier-refund void, plus a sweep

- **Guard placement.** The check moves into the service layer: the controller
  calls an `AccountingService` wrapper (e.g. `voidSupplierRefund`) that runs
  the chronological check before the model void. The controller never calls
  the model void directly. This fixes the class, not one call site.
- **Suffix check.** Removing an inflow dated D lowers every balance from D
  onward: for every date ≥ D, `running_balance − refund_amount ≥ 0` on the
  receiving account — not only the balance at D or today. Reuse the D2
  chronological routine with the refund amount as a negative delta at its
  original receipt date.
- **Atomicity.** Check and void run inside one DB transaction (better-sqlite3
  synchronous single connection), so a concurrent payment cannot slip between
  check and void.
- **Error.** Keep "Reverse the later spending first." Return the blocking
  transactions (id, date, amount, type) as structured data for the first date
  that would go negative. HTTP 409, not a bare 400.
- **Claim consistency.** A successful void sets the claim back to EXPECTED or
  PARTIAL; claim balance, ledger reversal and journal void post in the same
  transaction.
- **Same-day ordering.** Use the same intra-day sequence rule as the existing
  D2 guard so the paths agree.
- **Tests.** Void blocked when later spending would overdraw; void succeeds
  when every later date stays non-negative; blocked when the dip sits between
  receipt date and today while today's balance looks fine; a failed void
  leaves ledger, journal entries and claim unchanged.
- **Sweep.** Search for other direct controller→model void/delete/reverse
  calls on cash- or bank-affecting paths. Add a guard-rail test that fails if
  any controller calls such a model method without going through the guard,
  so future regressions are caught structurally.

#### Implementation record (2026-11-13)

- **Guard placement — deviation, accepted.** The chronological guard already
  lived inside `SupplierRefundModel.void` (commit `3ed1a6c9`), before the
  audit note was written. A model-internal guard is stronger than a service
  wrapper because it cannot be bypassed by any caller, so the proposed
  `AccountingService.voidSupplierRefund` wrapper was skipped as dead
  delegation. The audit-note premise ("controller invokes the unguarded model
  void") was stale.
- **HTTP contract.** `assertCashTimeline` now throws `BusinessRuleError(409)`
  carrying a `details` array of the blocking lines on the first deficit date
  (`id`, `date`, `amount`, `type`). `classifyError`/`handleBusinessError` pass
  `details` through; the supplier-refund, owner-equity, payment, expense and
  employee controllers all honor the embedded status. Red-first: three 400
  pins in `cashInflowReversal.test.ts` flipped to 409 failed before the fix.
- **Sweep findings and fixes.** `OwnerWithdrawal.update` and `Expense.update`
  re-timed cash outflows with only a point-in-time funds check at the new
  date. Moving an outflow earlier past other spending drove a later daily
  balance negative while the new date and today both looked fine — both edits
  returned 200 in red tests. Both now run the double `assertCashTimeline`
  (old and new method/date) inside the re-post transaction, mirroring the
  existing `OwnerCapital.update` pattern. A source-scan tripwire in
  `cashOutflowEditTimeline.test.ts` fails if any of the five cash-affecting
  models (`OwnerCapital`, `OwnerWithdrawal`, `Payment`, `SupplierRefund`,
  `Expense`) loses its `assertCashTimeline` reference.
- **Claim consistency — deferred.** No refund-claims table exists yet; the
  refundable-balance recompute already restores the cap when a refund voids.
  The claim-lifecycle rule lands with PRET-002.
- **Same-day ordering.** Daily-bucket running balance unchanged; matches D2.
- **Residual, closed.** Backdated CREATION of cash outflows (withdrawal,
  expense, credit-expense settlement) originally used only the point-in-time
  check. It now runs `assertCashTimeline` after the GL posting on the create
  path too, so a backdated create that would drive a later daily balance
  negative is refused and the whole transaction rolls back. Red-first in
  `cashOutflowEditTimeline.test.ts`; the source-scan tripwire was widened to
  `ExpensePayment`.

## D20 — The fallow gate: no baseline change was needed (2026-11-15)

**Context.** PR #1 (base `main`) failed the `fallow` CI job with
"14 above threshold". The naive reading — "the branch introduces 14 findings,
baseline them" — was wrong.

**Finding.** `fallow audit --gate new-only` attributes a finding to the branch
only when the **function** it names is new relative to the base. On this
branch exactly **one** function was genuinely introduced: the
`postExpenseEntry is called only from models/Expense.ts` test in
`cashOutflowEditTimeline.test.ts`. Its nested `for`/`if continue`/`includes`
scan gave it cognitive complexity 19 and CRAP 43.1. The other 13 findings are
inherited: they live in files that are new *as files* but whose functions
already exist on `main`, so the gate classifies them as legacy.

**Why the "14" was misleading.** `14 above threshold` is the health
**summary** — the count of every function over the CRAP threshold in the whole
repo. It is not the gate verdict. `fallow audit` exits 0 once no *introduced*
function breaches. Reading the summary as the verdict is the trap.

**Action taken.** Extract `findSourceFiles()` so the test body is flat. The
introduced set then went to 0, and `fallow audit --base <pr-base>` reports
`✓ No issues in 244 changed files`. **No baseline file was changed.**

**Why this matters.** `server/coverage/coverage-final.json` is gitignored, so a
baseline saved from this machine would encode a different coverage profile
than CI's. Three server suites (`supplierRefund`, `unappliedCashMigration`,
`unappliedCashGl`) take ~11.6 h each under `--coverage` locally but finish
normally on CI, so local coverage is not CI-equivalent and never can be by
hand. Saving a baseline from it **shrank** the baseline from 102 files to 35 —
which would have made CI fail on 79 files that the commit removed. The repo
rule stands: baseline the legacy backlog, gate only on what is new, and do not
manufacture a baseline remotely.

**Follow-up refactor targets.** All three of the worst inherited hot spots
are refactored now: `consumeFromOldestBatches` (#28),
`InvoiceCreationService.transaction` (#34) and
`SupplierRefundClaim.create`/`writeOff` (#38).

**Landed: `consumeFromOldestBatches` (#28).** The allocator is now a short
date guard plus one location-first call. The refactor removed the dead
flag-off branch and its batch-level fallback in `preReceiptFallback`, the
`consumeFallbackBins` and `warnMirrorShortfall` helpers that only that
fallback used, the unused `LegacyBatchRow` type, the `standard_cost` field
read that nothing consumed, and the `consumeFlagOn` name, which lied after
D31. Three characterization tests were added first: a batch with units and
no bins is refused and does not move, a batch received after the document
date is not consumed, and a negative quantity throws. The batch-level
fallback was provably unreachable: it required a batch in the warehouse but
its own query required a bin there, so its rows were always empty. All 307
suites and 2500 tests pass.

**Landed: `InvoiceCreationService.transaction` (#34).** `create()` is now
`prepareDraft` plus one transaction call. The write body became five named
steps in the original order — closed-period guard, replay, references,
invoice row, stock, GL, payment legs, credit offset, tail — each of which
reads on its own. Nothing was reordered: the closed-period rule still wins
over the backdated case, and replay still returns before any write. Two
characterization tests were added first, because neither edge had one: a
refusal on the second line rolls back the invoice, lines, movements,
customer ledger and GL the first line already wrote, and a replayed request
echoes the stored total, paid and balance figures without consuming stock
again. All 307 suites and 2502 tests pass.

**Landed: `SupplierRefundClaim.create`/`writeOff` (#38).** `create()` is now
three lines: validate the input, insert the row with its activity log, read
it back. `writeOff()` is four: prepare the plan (every guard, in the order
the caller should hear them), post the entry, record the amount, read it
back. The plan is one object — claim, amount, trimmed reason, date — so the
posting and recording steps cannot use different dates. Nothing was
reordered: the period guard still runs before the accounts are read, and the
GL still posts before the claim row is updated, so a refused write-off leaves
no trace. Three characterization tests were added first: a write-off inside a
closed period is refused with 400 and writes nothing (claim unchanged, no GL,
no supplier ledger row, no log), a write-off posts on its own
`write_off_date` rather than the claim date, and a cancelled claim cannot be
written off at the model level.

**Landed: `invoiceController.updateInvoice` (#53).** The route is now five
steps in the original order, all still inside the one `db.transaction`:
`prepareInvoiceEdit` (return and period guards, credit check, totals,
payments, invoice row), `reverseAndReopenStock` (old lines and their
reservations, stock reversal, reopen or release), `assertReservationBudget`
(unknown ids, the collapse rule, the per-reservation budget, stranded
releases), `rewriteEditedLines` (delete, consume, COGS) and
`repostEditedAccounting` plus `finishEditedInvoice` (void and re-post, both
customer balances, status). The reservation loop became
`buildContinuationContext`, `planContinuations`, `decideContinuation`,
`assertLegacyContinuationIsUnambiguous` and `legacyContinuation`; the budget
became `collectReservationClaims`, `readReservationBudget`,
`spendBudgetOnLines` and `releaseStrandedReservations`. The worst function
in the backlog is now 95 lines at cyclomatic 7 and cognitive 4, down from 453
lines at cyclomatic 77 and cognitive 104.

**Found while testing #53.** One characterization test was written first: an
edit that deletes a payment and then asks for more stock than exists returns
400 and leaves the invoice row, the lines, the payment, the customer ledger,
the journal and the physical stock exactly as they were. A second test showed
a separate defect: an edit never moved the customer ledger, so AR drifted from
the invoice total while the GL stayed correct. **Fixed 2026-11-30:** an invoice
edit now reverses its old `INVOICE` ledger row and appends a new row whenever
the customer, invoice number, date, or total changes. Payment and credit rows
remain untouched, and the existing transaction makes the correction atomic.
Issue #56 tracks this correction.

**Hard rule.** Save a fallow baseline only from a CI-equivalent run — that is,
from the coverage file CI itself produces. Never save a baseline from local
coverage. `server/coverage/coverage-final.json` is gitignored: a local file
encodes a different profile, and a baseline saved from it silently changes
which functions count as legacy. On this branch that attempt shrank the
baseline from 102 files to 35; if it had been committed, CI would have failed
on 79 files the commit had removed. When a local coverage run is not
CI-equivalent, do not baseline at all — fix the introduced finding instead
(which is what happened here).

**Also found.** The three suites that hang locally under `--coverage` are a
local-only problem (jest cannot exit cleanly with coverage in this
environment). They pass on CI. Worth a follow-up issue, not a blocker.


## D21 — Tech debt: the lazy `require` between `accountingService` and `cashBalanceGuard` (2026-11-15)

**Context.** ACCT-013 added a chronological cash guard. `AccountingService`
must call it, and `cashBalanceGuard` needs the account-balance helper that
lives in `accountingService`. A plain top-level import in either direction
closes a cycle, so `AccountingService.assertCashTimelineAfterOutflow` uses a
lazy `require('./cashBalanceGuard')` inside the method body. `SupplierPaymentService`
does the same for the ACCT-013 guard.

**Decision.** Keep the lazy require for now. Log it as tech debt. Do NOT fix
it in this change.

**Why it is debt.** The call is invisible to a top-level read. A future edit
can move the require, hoist it, or convert the file to ESM and break the guard
at runtime only. Tests would still pass if the guard were silently skipped,
because the error is thrown from inside the same transaction.

**Suggested fix (a separate change).** Extract the timeline check into a small
shared module that neither service owns — for example
`services/cashTimeline.ts` exporting `assertCashTimeline(db, paymentMethod,
fromDate)`. Both services then import it normally, no cycle, no lazy require.
`cashBalanceGuard` keeps only the running-balance SQL, or moves into that
module too.

**Not a blocker.** The dependency is real and acyclic at runtime. The debt is
readability and future fragility, not a present defect.


## D22 — "Pre-existing failure" claims require a clean-worktree baseline

**Date.** 2026-11-16. **Status.** DECIDED (process rule).

**Trigger.** While fixing BUG-013 I twice reported a failing suite as
"pre-existing" after running it with `git stash push`. Both claims were wrong:

- `git stash` leaves **untracked** files in place. The new migration `127` and
  the new test files stayed, so the "clean HEAD" run was not clean.
- `database.ts` remained modified in one run, so migration 127 was still
  registered and still applied.

**Established facts (clean worktree, `git worktree add --detach`).**

| Suite | `c0f465c8` flag-OFF | `5e38a321` flag-OFF | my branch flag-OFF |
|---|---|---|---|
| `maintenance-reconciliation-cli` | PASS | PASS | was FAIL → fixed |
| `auditStockRemediation` (F-024 ×2) | PASS | PASS | was FAIL → fixed |

So neither suite was ever pre-existing-broken. I broke both:

1. `maintenance-reconciliation-cli.test.ts` — I added
   `DELETE FROM batch_stock_by_location` to a spec that builds its **own**
   minimal schema with no such table → `SqliteError: no such table`.
2. `auditStockRemediation.test.ts` F-024 — the fixture's plain
   `INSERT INTO batch_stock_by_location` collided with the row BUG-013's
   ungated write now creates → `UNIQUE constraint failed`. Same class as
   `auditReservationHeaders`, fixed the same way (`INSERT OR REPLACE`).

**Rule.** Measure every baseline in a clean git worktree
(`git worktree add --detach <path> <commit>`), never via `git stash`. A failing
test is not "pre-existing" until it reproduces there. Report the commit and the
worktree path with the claim.

## D23 — BUG-013: the flag never chooses WHICH source is written

**Date.** 2026-11-16. **Status.** DECIDED (implemented).

**Rule.** `feature_batch_locations` chooses which source the sellable query
**READS** (`stock_balances` mirrors vs `batch_stock_by_location` bins). It must
never decide whether a source is **MAINTAINED**. Every write path writes BOTH
`stock_batches.quantity_remaining` and `batch_stock_by_location.quantity_physical`
unconditionally; the location write is additional, not alternative.

**Audit of every write path that touches `feature_batch_locations`.** Result:
the pattern is correct everywhere EXCEPT one site, which was the BUG-013 defect.

| Site | Writes master | Writes location | Verdict |
|---|---|---|---|
| `StockMovement.recordMovement` → `syncBatchStockByLocationForNewBatch` | yes | yes (ungated) | correct |
| `StockMovement.consumeLegacyBatches` / backdated fallback | yes | yes (ungated decrement) | correct |
| `StockMovement` expiry-transfer drain (`~1543`) | yes (zero) | yes (zero) | correct |
| `StockMovement` damage-transfer drain (`~1650`) | yes (zero) | yes (zero) | correct |
| `StockMovement` transfer-void restore (`~1958`, `~1993`) | yes (outside branch) | yes (additional) | correct |
| `Invoice.restoreSaleBatchQuantities` (`~652`) | yes (outside branch) | yes (additional) | correct |
| `invoiceReturnService.reverseBatchRestore` | **no when flag ON** | **no when flag OFF** | **BUG — fixed** |
| `syncStockBalancesExtension` | n/a (derived mirror) | reads bins | correct, gated by design |
| `PurchaseReturn` / `StockReservation` / `physicalCountLayers` | n/a | gated reads/guards | correct |

**The defect.** `reverseBatchRestore` used `if (batchFeatureOn) {location} else
{master}`. With the flag ON, voiding a return removed units from
`stock_balances` while `stock_batches.quantity_remaining` kept them → invariant E
broke with `diff: -4`. Fix: the master decrement moved OUT of the branch; the
location decrement stays as an additional guarded write.

**Regression test.** `server/src/__tests__/batchLocationVoidInvariants.test.ts` —
buy, sell, return, settle, void, then assert invariants A–J once per flag state
in the same file. Proven red-first: flag-OFF passed, flag-ON failed with
`Expected 8, Received 4` against the old branching code.

**A read-path corollary, found by the full flag-ON suite.** The write-path fix
alone is not enough. The flag-on sellable query walked
`batch_stock_by_location` with an INNER JOIN, so a batch with NO location row was
invisible. That was masked while the whole warehouse had no location rows (the
`batchRows.length === 0` fallback caught it), but a PARTIAL set — one covered
batch, several uncovered — fell through both paths and refused the sale.

Fix: `consumeFromOldestBatches` merges in batches that carry
`quantity_remaining > 0` but no location coverage, at their master quantity, and
re-sorts into the documented expiry/FIFO order. The flag still chooses which
source is READ; a missing row now means "not tracked yet", never "gone".

**Two more write paths, found by the per-path A-J matrix.** A matrix that runs
every flag-branching stock write under both flag states found two defects the
sentence "the flag never chooses which source is WRITTEN" already predicted:

1. `sellableAvailabilityByWarehouseSql` (flag on) read ONLY
   `batch_stock_by_location`. A batch with no location row was invisible to
   `getSellableAvailability` even though `consumeFromOldestBatches` could sell
   it. Rewritten as a UNION ALL of (a) location-covered batches read from bins
   and (b) uncovered batches read from `sb.quantity_remaining`. The residual
   (unbatched) branch deducts EVERY batch in both flag states, so it never
   double-counts.
2. `voidTransfer` gated its `batch_stock_by_location` writes on the flag, but
   the transfer that CREATED those rows is ungated. A flag-OFF void drew the
   master batch down and left the destination bin holding the units. Both
   location writes are now unconditional, matching the ungated create.

## D24 — BUG-013: the flag defect is a PATTERN, not one site

**Date.** 2026-11-16. **Status.** DECIDED (implemented). **Supersedes** the
"correct everywhere EXCEPT one site" verdict in D23's audit table.

**Trigger.** D23 closed with one site fixed and a table that marked the other
nine "correct". The table was built by reading each site, not by running it. A
structural guard and a per-path matrix then found **six** gated writes, not one.

**The six sites.** Every one is the same shape: the master write runs
unconditionally, the location write sits behind the flag.

| # | Site | Found by |
|---|---|---|
| 1 | `invoiceReturnService.reverseBatchRestore` | the void rehearsal (D23) |
| 2 | `StockMovement.voidTransfer` (~2024, ~2054) | `batchLocationPathMatrix.test.ts` |
| 3 | `StockMovement.recordExpiryTransfer` drain | `batchLocationPathMatrix.test.ts` |
| 4 | `StockMovement.recordDamageTransfer` drain | `batchLocationPathMatrix.test.ts` |
| 5 | `PurchaseReturn.drawSourceBatchLocations` (variable-gated) | `bug014PurchaseReturn.test.ts` |
| 6 | `PurchaseReturn.restoreConsumedReturnBatch` + legacy restock | `bug014PurchaseReturn.test.ts` |

`Invoice.restoreSaleBatchQuantities` and `Invoice.reconsumeRestoredInvoiceItems`
(a seventh and eighth) were found by `bug014InvoiceDeleteRestore.test.ts` and
`bug014ReverseStock.test.ts`.

**Decision 1 — fix every site, allow-list none.** The guard must pass with ZERO
exceptions. An allow-list would have hidden exactly the sites the guard exists to
catch, and a reviewer cannot tell a legitimate exception from the next defect.

**Decision 2 — read a missing location row as "not tracked yet", never "gone".**
A batch with no bin row is a pre-flag-on batch. The repair is a get-or-create of
the DEFAULT bin (`StockMovementModel.mirrorBatchLocationDelta`), applied
unconditionally, clamped at zero because the table CHECKs the physical quantity.

**Decision 3 — do not throw on the flag-OFF path.** `drawSourceBatchLocations`
may throw when the bins are authoritative and a shortfall is unexplained, but
only under the flag. With the flag off the bins are not authoritative, so a
shortfall drains the DEFAULT bin instead. Throwing there would regress a working
purchase return.

**Decision 4 — the guard reads the source, it does not read a list.**
`batchLocationWriteGuard.test.ts` tokenises brace depth, tracks the stack of
enclosing flag blocks — including the `const on = isFeatureEnabled(...)` alias
form, which is how the fifth site hid — and fails on a table write inside one. A
second test fails if a file that mentions the flag is missing from the scanned
set, so a new branching file cannot slip past.

**The ninth characteristic — coverage is per unit.** The UNION ALL fix in D23
treated coverage as per batch. `batchLocationDoubleCount.test.ts` proved three
consequences: a partly covered batch's unmirrored units vanish; a bin in another
warehouse is deducted from the wrong warehouse and counted twice; and a
expired batch filtered out of the branch returns through the residual. The
deduction is now per unit, split by the same two attributions the branch counts,
and unfiltered.

**Why the D23 table was wrong.** "Correct" was a claim about intent, read from
the code. "Six sites found" is a claim about behaviour, produced by running the
paths under both flag states and by a guard that cannot be argued with. Trust the
second kind. Record a verdict only next to the check that produced it.

## D25 — BUG-013: what is fixed, what is open, and the evidence for each (2026-11-16)

**Context.** D23 and D24 each recorded a verdict about the same defect from a
different angle: D23 named one site, D24 corrected that to a pattern of six.
This entry is the status of the work, not another reading of the code. It exists
so a later reader does not have to re-derive which parts are done.

**Fixed — six write sites.** Every write to `stock_batches` or
`batch_stock_by_location` now moves BOTH sources in every flag state. The shared
fix is `StockMovement.mirrorBatchLocationDelta(batchId, warehouseId, delta, db)`,
which creates the bin row when the batch was never tracked (a missing bin row
means "not tracked yet", never "gone").

| # | Site | Shape of the defect |
|---|---|---|
| 1 | `syncBatchStockByLocationForNewBatch` | wrote the bin only flag-on |
| 2 | `consumeLegacyBatches` | master decremented, bin kept the units |
| 3 | backdated fallback (ACCT-006, ~1378) | same shape |
| 4 | `invoiceReturnService.reverseBatchRestore` | master unconditional, bin flag-on |
| 5 | `voidTransfer` (two writes) | master removed, destination bin kept the units |
| 6 | `recordExpiryTransfer` / `recordDamageTransfer` | location drain flag-gated |

**Fixed — three sellable-query defects.** The flag-on branch of
`sellableAvailabilityByWarehouseSql` read only the bin table. (1) Coverage was
Boolean, so a partly covered batch's unmirrored units vanished. (2) The residual
grouped by the batch's warehouse while the branch grouped by the bin's, so a
batch whose bin points elsewhere was counted twice. (3) The residual mirrored
the branch's filters, so an expired batch returned through the residual. The
deduction is now per unit, split by the same two attributions, and unfiltered.

**Fixed — migration 127.** `127_backfill_batch_stock_by_location.sql` (registered
`config/database.ts:2469`) seeds missing DEFAULT locations, inserts one DEFAULT
row per batch, repairs stale rows, and raises the `stock_balances` mirrors. It is
idempotent, and its filename must not change: `schema_migrations` stores its
checksum, so a rename re-runs an already-migrated database.

**Evidence.** The full server suite is green on the final head `f4088c6f` in both
flag states: 282/282 suites, 2261/2261 tests. The flag-ON run is opt-in
(`TEST_FORCE_BATCH_LOCATIONS=1`) and never runs in CI.
`bug013LegacyUpgradeRehearsal.test.ts` upgrades a populated pre-migration
database through migration 127 as a file, then sells, returns, transfers and
voids with invariants A–J holding and the per-bin drift check empty. Red-first:
with the migration call removed, the two migration cases fail. Row counts before
→ after: batches 2 → 2, batchesWithoutLocation 2 → 0, batchLocations 0 → 2,
zeroBalances 2 → 0, batchQty 35 → 35, locationQty 0 → 35.

**Still open.**

1. **The flag default stays OFF.** The seed at `add-batch-location-model.sql:24`
   is still `'0'`. Turning it on is an operational step per database, taken only
   after migration 127 has run there.
2. **Task 8.6 exit criteria are NOT met.** Criterion 4 in particular is unmet:
   `CompanyReport.ts:154`, `Dashboard.ts`, `PhysicalCount.ts`, `Production.ts`
   and `Item.ts` still read `stock_batches.warehouse_id` or
   `stock_balances.quantity`. The old columns must not be dropped.
3. **Drift is verified on the rehearsal fixture, not on the live databases.**
   Run `GET /inventory/batch-reconciliation` after the migration reaches each
   database and confirm zero rows.

**Decision — record the status next to the artifact that proves it.** Each line
above names the file or the command that produced it. A status without its
check is a claim, and D23/D24 are the cost of writing one.

---

## DECIDED — a reserved invoice line changed to a different item

**Status:** DECIDED by Gull. Release the old reservation when an invoice edit
changes the line to a different item. If the user changes the line back later,
they must create or take a new reservation. PR #41 stays draft until reviewed.

**The situation.** An invoice line sold item A against reservation A. The user
edits the invoice and changes that line to item B. An edit reverses the line and
re-creates it, so the reversal reopens reservation A (it returns item A's units
to its bin and marks A ACTIVE again). The re-created line is item B, so nothing
links to A and nothing takes it back. Reservation A stays ACTIVE with its
quantity held, on an invoice that no longer contains item A.

**What I measured, not assumed.** `Finding 19` in
`server/src/__tests__/reservationWorkflowRegressions.test.ts` pins the current
outcome. Setup: item A has 5, a 3-unit reservation, sold, then the line is
edited to item B. Result:

| Reading | Value | Meaning |
|---|---|---|
| reservation A status | ACTIVE, quantity 3 | the hold came back and stayed |
| item A bin | physical 5, reserved 3, available 2 | 3 units held and never owed |
| reservation A child rows | 3 reserved, 3 allocated | header and children agree |
| item A `quantity_remaining` | 5 | the batch is whole |
| invoice line `reservation_id` | NULL | the line no longer names A |
| item B bin | physical 2, reserved 0 | B is unaffected |

So this is a **stranded hold**, not corruption. The header and child rows agree,
the batch is whole, and no stock is lost or double-counted. The cost is that 3
units of item A are reserved forever and the quantity, reference and ledger row
of reservation A outlive the sale. I first expected negative availability; the
measurement showed otherwise, and the table records the real state.

**Options.**

1. **Release the old reservation when the line's item changes.** On edit, if a
   line's reservation no longer matches the new item, release rather than
   reopen it. Cheapest and safest: no stranded hold, and the "closed order stays
   unreserved" rule is untouched. Consequence: if the user restores the line to
   item A afterwards, the reservation must be re-created or re-taken, so a
   change-then-change-back is not perfectly symmetric.
2. **Block the change while the reservation is active.** Return 409 asking the
   user to release the reservation first. Most explicit and the least
   surprising accounting, but it turns a data cleanup into a workflow refusal.
3. **Re-link by item, not by position.** Keep the reopen, then link the new line
   to the active reservation whose `item_id` matches. Silent and convenient, but
   it can attach a line to a reservation the user never chose, and with two
   reservations for one item it is ambiguous again - the same class of bug as
   NEW-1.

**My recommendation.** Option 1. It fixes the leak at the point the mismatch
becomes known, keeps every reservation traceable to a line that exists, and
reuses `release`, which already has the accounting and bin logic and is covered
by tests. It is also the smallest diff. Options 2 and 3 change user-visible
behaviour or reintroduce positional guessing.

**Decision.** Gull approved Option 1: release the old reservation when the item
changes. A later change back requires a new reservation; do not silently reuse
the released reservation.

**Implemented on PR #41.** `StockReservationModel.releaseById` is the release
path: id-based, because the existing `release` looks up by reference
doctype/docno and an edit knows the id; ungated, because the flag selects what is
READ while a release is a write. It drains the allocation, deletes the child
rows and sets `RELEASED` with `quantity_reserved = 0`, so release is terminal and
a later reopen or restore has nothing to hand back. The edit releases the old
reservation for a line whose `item_id` changed instead of reopening it, and the
relink resolver now skips a `RELEASED` reservation, so the new line links to
nothing and behaves as an ordinary unreserved sale. A same-item edit still
follows the normal reopen rule. `Finding 25` covers the four cases (release,
change-back, cancelled source order, same-item control); `Finding 19` was
rewritten to read the same scenario the other way rather than deleted, so the
stranded hold cannot return unnoticed.

---

## DECIDED — partial return of a line sold from two bins

**Status:** DECIDED by Gull. Record exact per-bin draws for every new sale and
return goods to those recorded bins. For historical sales with no bin record,
ask the user to choose the return bin. PR #41 stays draft until reviewed.

**Root cause (found, not guessed).** The per-bin ledger is written only for a
reservation-backed line — `recordLineBinDraw` in `InvoiceCreationService.ts` sits
inside `if (reservation)`. A plain FIFO sale records **no** per-bin draw at all.
So the exact mapping this PR relies on does not exist for the most common sale,
and a partial return cannot replay it.

**Reproduced.** One batch, 4 units on rack R and 6 in DEFAULT. A single
unreserved line sells 8, drawing from both bins (R 4 → 0, DEFAULT 6 → 2). The
line's `invoice_item_bin_consumption` rows are empty. A 2-unit return puts both
units into DEFAULT:

| | before sale | after sale | after 2-unit return |
|---|---|---|---|
| rack R | 4 | 0 | 0 |
| DEFAULT | 6 | 2 | 4 |

**Options.**

1. **Record the per-bin draw for every sale (recommended).** Move
   `recordLineBinDraw` out of the reservation branch and write the FIFO
   consumption of every line. The return then replays what actually happened,
   exactly. Cost: a write per sale line on the hottest path, and a backfill
   question for existing rows — those fall back to the current walk. This is the
   only option that makes a partial return *correct* rather than merely
   consistent.
2. **Allocate proportionally to the original draw.** No new writes; when a draw
   exists, return the quantity in the same ratio. Not exact — a customer returns
   physical goods, not a ratio — and needs option 1's data anyway to be exact.
3. **Ask the user which bin the goods came back to.** The only fully truthful
   answer, and the only one that works for a batch with no history. Cost: a UI
   decision on every partial return, and it does not help a same-batch case
   where the user has no reason to know which bin paid.
4. **Return to DEFAULT always (today's behaviour).** Simple and predictable, but
   it moves stock to a bin that may never have held it and leaves the real bin
   short — the same defect GLM reported for racks.

**My recommendation.** Option 1, then option 3 only where no draw exists. Option
2 is a heuristic dressed as a rule; option 4 is a known-wrong answer that only
looks tidy.

**Decision.** Gull approved Option 1 for new sales and Option 3 for historical
sales with no draw: persist exact bin consumption for every sale, replay it for
returns, and require a user-selected bin when historical data has no location
record. Do not infer missing historical allocations.

**Implementation status correction (2026-11-19).** This entry records an
**existing implementation gap**, not an unresolved product decision. The rule was
already agreed; the code did not follow it. Four root causes were found and
fixed on branch `mfbgull/reservation-bin-decisions`:

1. `recordLineBinDraw` ran only inside `if (reservation)`, in
   `InvoiceCreationService.createInvoice` and
   `invoiceController.consumeInvoiceItemsAndPostCogs`. It now runs for every
   line, so a plain FIFO sale records its draws.
2. FIFO consumption entries carried no `locationId`. `drainBinsForTake` now
   returns the drained bins as `bins: [{ location_id, quantity }]`, and
   `consumeBatchesByLocation` / `consumeLegacyBatches` pass them through, so one
   batch draining two bins writes two ledger rows.
3. A return line with no ledger row fell back to the warehouse `DEFAULT` bin.
   `resolveReturnBins` now rejects it with 400
   (`Line N has no recorded bin draw; choose the bin to restock it into`), and
   validates the chosen bin exists and belongs to the restock warehouse.
4. A second partial return of the same line restarted its bin walk at the first
   bin and over-filled it. The walk resumes from `invoice_return_batches`, which
   now records the returning `invoice_item_id`, and the seed names a slot by
   batch AND bin so it addresses the same slot the walk does.

`GET /invoices/:id` marks such lines with `requires_return_bin` and returns the
recorded draws as `bin_consumption`. The Flutter return dialog asks for a bin on
exactly those lines and sends it as `location_id`. The client learns the bins
from `GET /api/inventory/locations?warehouse_id=`, the first location API in the
product. Tests: `server/src/__tests__/invoiceReturnBinChoice.test.ts` (15),
`server/src/__tests__/locationsRoute.test.ts` (5), Finding 23 in
`server/src/__tests__/reservationWorkflowRegressions.test.ts` rewritten to pin
the fix, `test/features/sales/invoice_return_bin_choice_test.dart` (3).

---

## DECIDED — an edit that changes the number of lines

**Status:** DECIDED by Gull. Split one reservation across multiple edited lines.
Reject an edit that collapses multiple reservations into one line with a clear
409. PR #41 stays draft until reviewed.

**(a) Two reserved lines collapsed into one.** Returns 400: `sellable stock 0,
requested 4`. Both reservations reopen, but an edit can keep only one per line,
so the whole 4-unit line is forced onto a 2-unit reservation, and a
reservation-backed line never falls back to FIFO. The transaction rolls back
fully, so nothing is corrupted — the edit simply cannot be made.

**(b) One reserved line split into two.** Returns 200, but only the first new
line takes the reservation. The second is unlinked, and the reservation keeps 2
units held that nothing owes — the stranded hold from NEW-2, reached by
splitting.

**(c) An unreserved line.** Round-trips exactly. This is the control.

**Options.** (1) Split the reservation proportionally across the new lines,
rejecting a collapse that exceeds it. (2) Refuse both resizing edits with a
clear 409 and tell the user to release first, matching Option 2 of the NEW-2
entry. (3) Leave as is — accept the 400 as the answer for (a), and accept the
stranded hold in (b).

**My recommendation.** Option 1 for (b), because a split is a normal edit and
leaving a stranded hold behind is silent damage. Option 2 for (a), because one
line cannot honestly consume two reservations and a 409 is clearer than a 400
about "sellable stock". Both are cheap; neither blocks this PR.

**Decision.** Gull approved Option 1 for splits and Option 2 for collapses:
divide one reservation across the resulting lines; return a clear 409 when a
single resulting line would need to consume multiple reservations.

**Identity (ruled by Gull).** An edit identifies each line by the optional
per-line `id` from the invoice detail response. The server validates that every
submitted `id` belongs to the invoice being edited and rejects a duplicate. A
retained line whose item changed releases its old reservation. An old line whose
`id` is absent counts as deleted, so its reservation reopens only when the source
order is active. A split keeps the old `id` on one resulting line; the added
lines omit it and the one reservation is divided across them. For older clients
that send no ids, `reservation_id` is used only when it identifies a line
unambiguously; otherwise the edit fails closed with 409. Pairing by array
position or by quantity is never done.

**Implemented on PR #41.** Id-based pairing replaces the positional pairing that
GLM flagged as HIGH. The collapse rule is enforced twice: once on line counts per
item, and once on the per-reservation budget. Any reservation quantity that no
resulting line takes is released, so a resize cannot strand a hold.

**Combined-branch follow-up (PR #41 + PR #42).** PR #42's form keeps the
`reservation_id` on a line whose item changed, because the form has no other way
to say the line still exists. The server therefore treats that resent link as
VOID, not as a claim on the hold it just released: the link is not budgeted, and
the edit does not fail. Without this, an ordinary item change from the real client
returned 409 "reservation N holds 0 but the line requests X". Covered by Finding 29
in `server/src/__tests__/reservationWorkflowRegressions.test.ts`.

---

## DECIDED — Decision C: an edit that drops a reservation link whose source order is terminal

**Status:** DECIDED by Gull (2026-11-19). This decides what an invoice edit does
with a same-item reservation link it cannot reopen. Branch
`mfbgull/reservation-bin-decisions`.

**The case.** A line names `reservation_id` R. The edit keeps the item, so the
normal rule is to reopen R. R's source sales order is not active any more (it is
completed, cancelled or otherwise terminal), so `reopenForInvoiceLine` cannot
reopen it. The old code returned 409 and refused the whole edit, so the user
could not correct an invoice after the order that funded it was closed, and the
hold stayed `CONSUMED` against a line that no longer names it.

**Decision.** Keep the existing behaviour when the source IS an active sales
order: reopen the reservation. When the reference is not an active sales order,
including a terminal one, release that reservation by id: terminal `RELEASED`,
`quantity_reserved = 0`, bin rows removed. Never leave it `CONSUMED`, and do not
answer 409 for this case.

**Scope.** The release lives in the edit route (`updateInvoice`), not in
`reopenForInvoiceLine`. Putting it in the shared reopen helper would change the
void and cancel semantics, which Decision A's tests pin. `canReopenById` is the
only new public API on `StockReservationModel`; the release reuses the existing
`releaseById`.

The 409 answer is kept for the shape it was written for: an edit that still
claims a reservation the server can neither reopen nor release. That edit fails
closed and rolls back, release included, because both run in the same
transaction.

**Tests.** `server/src/__tests__/reservationWorkflowDecisions.test.ts`,
`describe('Decision C: an edit that drops a reservation link releases a hold it
cannot reopen')` — three red-first cases (terminal order, non-order reference,
cancel) and two negative controls (active order still reopens; an edit that
still claims the hold still fails closed with 409).

---

## Verification correction — GLM server suite count at f3b4c5f6

GLM's first review report overstated neither the pass result nor a failing test,
but its reported count of 294 suites / 2,380 tests was from a filtered Jest run.
The command `npx jest src/__tests__` treated that path as a filter and omitted
`src/services/__tests__/accountingCashLookup.test.ts` (1 suite, 18 tests).

GLM reran the exact server CI command, `npm test`, at commit
`f3b4c5f6a16880da363422c70f3aeda6b175014a`. It passed 295 suites / 2,398 tests,
matching both CI runs on that commit. GLM corrected its report and confirmed the
worktree remained clean with no code changes.
---
## DECIDED — an invoice edit is refused once a return has been recorded
**Status:** DECIDED by Gull (2026-11-20). Branch
`mfbgull/reject-edit-after-return`, stacked on PR #45
(`mfbgull/fix-new-g-stock-precision`, commit `439ed80a`).
**The case.** GLM found this in the PR #45 review. `invoice_return_items
.invoice_item_id` references `invoice_items(id)` with no ON DELETE cascade. An
invoice edit deletes and recreates the invoice line rows. Once a return exists,
that delete violates the foreign key and SQLite aborts with `FOREIGN KEY
constraint failed` — a raw 500 thrown deep inside the update transaction.
**Decision.** Refuse the edit with HTTP 409 before any write, using the existing
`BusinessRuleError` and route response pattern. The message is: "This invoice
cannot be edited after a return has been recorded."
**Scope.** The guard fires for ANY recorded `invoice_return_items` row for the
invoice, partial or full. A voided return keeps its item rows, so its reference
is still live and it blocks the edit too. This is one referential-integrity rule,
not a new workflow choice. No migration and no data backfill: the reference is
what it is; the edit is what must stop.
**Tests.** `server/src/__tests__/invoiceEditAfterReturn.test.ts` — two real-route
cases (partial return, full return) that create the invoice, record the return,
then attempt a normal PUT with the client's line `id` and `reservation_id`. Both
assert 409, the exact message, and that invoice item ids/quantities, return-to-line
references, `stock_batches`, `batch_stock_by_location`, reservations, stock
movements and journal lines are byte-for-byte unchanged. Red-first: both cases
returned 500 before the guard. Revert-proof: removing the guard restored the 500.

## D26 — Review-cycle state and the open product calls (2026-11-16)

**Context.** The GLM/PI review cycle produced two reviews (money-path
`audit/GLM-REVIEW.md`, UX `audit/GLM-UX-REVIEW.md`) and one stock review
(`audit/GLM-STOCK-REVIEW.md` — note, 2026-11-18 correction: that file was never
merged to main; it exists only on the local branches `glm/stock-review` /
`glm/stock-review-ids` at `66e09945`), plus three draft PRs. This entry records what is
settled and what is a proposal awaiting a product call.

**Settled.**

- `main` = `origin/main` = `7a96e6d8`; CI green on that SHA.
- Three draft PRs are open: `#3` (D21 extraction), `#4` (UX fixes + parked
  tests), `#5` (review docs).
- The stock findings were **not reproduced**. They are read-only reasoning.
- PI is on a read-only review/environment task, including `#3`.
- The full-suite lock is unassigned.
- Next order: S-2, then the F-3 dating decision and reproduction, then S-3, S-4,
  S-1, S-5, S-6, S-7.
- D21 is **implemented** in draft PR `#3`; it is not merged and not resolved.
- The earlier "no keyless Flutter caller" claim was corrected by `653dfe43`. Its
  own claim that `POST /supplier-refunds/:id/void` is key-mandatory is **wrong**
  (Flutter-only commit; the void route/handler call no idempotency helper and
  there is no `SUPPLIER_REFUND_VOID` scope). Verified at runtime by GLM: a
  keyless void returns HTTP 200. The write-off route *is* key-mandatory.

**PI read-only findings (`readonly-cycle-report.md` v1 / `readonly-cycle-report-v2.md`).**

- PR `#3` @ `971c4f5b`: **NO FINDINGS**, behaviour-preserving. PI re-ran 7
  suites / 67 tests (exit 0); the same on `7a96e6d8` gives 69 (the F-2 two-test
  delta, not a PR #3 regression). **The coordinator has since independently
  re-run the same 7 suites / 67 tests, exit 0, on a clean ext4 worktree at the
  exact SHA (log `/home/fawad/logs/minierp-orchestration-20261116/coordinator-pr3-targeted.log`;
  clean status, `diff --check` passes) and CI is green on the exact SHA. PR #3
  remains draft; review is not merge approval. The full suites / `scripts/check.sh`
  were NOT run.**
- PI v2 withdrawals: the NTFS→BUG-011 causal claim, and the F-3 "the ONLY
  reversal that breaks the rule" universal claim (only the `reverseLedgerEntry`
  caller inventory is known). F-3 is now runtime-reproduced by GLM; the missing
  key was a red herring (see OPEN-DECISION 1).
- Repo + dependencies are on NTFS; the ext4 move is **pending Gull's approval**
  and not executed. Proposal doc `audit/NTFS-TO-EXT4-PROPOSAL.md` **exists**
  (tracked; added in `f75c6777`) — the reference is valid.
- Regenerated artifacts: generator
  `test/features/accounting_report_regressions_test.dart`; two JSON files change
  one date line each; nine PNGs change nine rendered date glyphs. No broader
  claim of substantive non-date change is made.
- Preferred artifact fix: a **deterministic test clock**, pending Gull. Do not
  accept `.gitignore` alone for tracked artifacts, `assume-unchanged`, or
  commit-once as recurring-churn fixes.

**Deferred backlog preserved.** Stage-2 keys, D20, BUG-011, task 8.6, mobile
keys, the remaining mutating-endpoint keys, and the first-deployment checklist.

**OPEN-DECISION — proposals, not decisions taken.** Each needs Gull's call.
**All five items are RESOLVED as of 2026-11-26.** Item 1 (F-3 dating → Option
A), item 2 (F-1 two-step write-off → remove the guard), item 3 (UX-7 Urdu
write-off wording → دستبرد; UX-5 standalone claim screen → Option A, build it),
item 4 (audit-artifact policy → Option B, the capture date is an input and the
rule is written down), and item 5 (ext4 move — already done, verified). No open
decision remains in this record.**

1. **Money F-3 dating. — RESOLVED 2026-11-26, Gull: Option A.** PI escalated
   the discrepancy. Any decision must keep both accounting stores consistent.
   (The note below was written 2026-11-16, when no dating implementation
   existed yet. It is kept as the record of what was found.)
   **Correction on record (2026-11-16):** an earlier claim that the F-3 test
   "masks an HTTP 400 because the void request omits a mandatory
   `Idempotency-Key`" was **WRONG**. `POST /api/supplier-refunds/:id/void`
   requires **no** key: the route (`routes/supplierRefunds.ts:34`) and handler
   (`controllers/supplierRefundController.ts:162`) call no idempotency helper;
   there is no `SUPPLIER_REFUND_VOID` scope (only `SUPPLIER_REFUND_CREATE`,
   `SUPPLIER_REFUND_CLAIM_CREATE`, `SUPPLIER_REFUND_CLAIM_WRITE_OFF`). The
   claim came from the `653dfe43` commit message, which is Flutter-only and
   inaccurate about the server, and from the coordinator's own reading of it;
   the coordinator has since confirmed the correction. **Runtime verification
   (GLM, isolated test-only worktree):** F-3 unwrapped with the keyless void
   returned `HTTP 200`, and the **first failing assertion is the as-of
   GL/subledger comparison** (`Expected 0, Received 3000`) — **not** a masked
   400. Adding a key is optional and does not change the handler. The F-3 test
   now carries a header comment recording this; F-3 was parked at the time.
   The options put to Gull were:
   - **Option A — same-date reversal** — align with the house primitive
     `ledgerUtils.reverseLedgerEntry`, whose correction is dated at the
     original row's `transaction_date`. The complete non-test writer inventory
     of `reverseLedgerEntry` on this tree is `invoiceReturnService.ts:1481`,
     `Payment.ts:198/:222/:726/:732`, `SupplierBill.ts:145`, `Purchase.ts:736`,
     and `Invoice.ts:1099`; `SupplierRefundModel.void` is **not** among them —
     it builds its own supplier-ledger void dated today (UTC). Respect the
     period lock exactly as `Payment.delete` does. Stores agree at every as-of
     date. **No claim is made that every reversal path uses the primitive** —
     the inventory covers `reverseLedgerEntry` callers only, not every ledger
     write, so a universal claim is unsupported.
   - **Option B — current-date GL and subledger reversal together**, preserving
     historical postings. Wider scope.
   A UTC-only adjustment does **not** resolve the as-of mismatch, so it is not a
   standalone option.

   **RESOLVED (2026-11-26, Gull): Option A — same-date reversal.** The full
   decision record is in `## F3 — refund-claim void money-dating` below (Gull,
   2026-11-17, msg_ca9008067d4f). The supplier-refund void landed in `e301300`
   and merged via PR9 (`29457260`); the F-3 case is unparked and passes as an
   ordinary regression.

   One money path still dated its counter-entry "today" and is now aligned.
   `PurchaseReturn.voidReturn` wrote the `CREDIT_NOTE_VOID` supplier-ledger row
   at `new Date().toISOString()`, while the GL lines of the same return were
   voided at their own date. Fixed 2026-11-26: the counter-entry now carries
   `credit_notes.credit_date` (fallback `header.return_date`), plus a
   closed-period assert on the date actually used. Red-first evidence: the new
   assertion in `server/src/__tests__/purchaseReturn.test.ts` failed with
   `Expected: "2026-08-01" / Received: "2026-11-26"` before the fix, and passed
   after it. `server/src/__tests__/purchaseReturn.test.ts` 15/15 and six
   dependent suites (116 tests) pass; `npm run typecheck` and `eslint` are
   clean. The stock `movement_date` of the same void (`PurchaseReturn.ts:851`)
   is deliberately NOT changed — stock dating is a separate product call, and
   this decision covers money only.
2. **F-1 (money review) — RESOLVED 2026-11-26, Gull: REMOVE the guard.**
   (Product choice, not an ambiguous finding ID.) F-1 is
   a real, defined finding (`audit/GLM-REVIEW.md`, on `glm/audit-reviews`): a
   claim can never be written off in two steps. `writeOff` calls
   `assertNoActivePosting(db, 'REFUND_CLAIM_WRITE_OFF', id)`
   (`SupplierRefundClaim.ts:250`, guard `:1113-1121`), which refuses any second
   write-off because the first already posted active lines. The docstring at
   `:218-219` says a smaller amount "leaves the claim PARTIAL", implying the
   remainder can be written off later — it cannot. The choice is one of:
   - **Keep the guard** (one active write-off per claim). Then the `:218-219`
     docstring is wrong and must be corrected; a partial write-off strands the
     remainder in PARTIAL with no permitted resolution. The existing pins at
     `supplierRefundClaims.test.ts:329` and `:385` stay.
   - **Relax the guard** to allow repeated *deliberate, different-amount*
     write-offs (the API already supports a partial `data.amount`). Then F-1's
     proposed two-step test is added and the `:329`/`:385` pins are updated.
   This is Gull's product call. It is **not** a question about which finding ID
   "F-1" refers to.

   **RESOLVED (2026-11-26, Gull): the guard is REMOVED.** A claim may now be
   written off in several deliberate steps until the missing balance reaches
   zero. Gull's condition: the double-click protection moves to the
   **Idempotency-Key**, which this route already requires
   (`routes/supplierRefunds.ts:26` → `startRequiredIdempotentRequest` in
   `supplierRefundClaimController.ts:158`). One key = one step: a repeated key
   replays the first response and posts nothing new. A *second* step must carry
   a new key. The remaining-balance cap is unchanged and still refuses any
   total above what is missing (`SupplierRefundClaim.ts:276`), so the GL can
   never exceed the claim's own value.

   - Code: `assertNoActivePosting(db, 'REFUND_CLAIM_WRITE_OFF', id)` deleted
     from `server/src/models/SupplierRefundClaim.ts` (was `:289`). The general
     helper stays for `OWNER_CAPITAL` / `OWNER_WITHDRAWAL`.
   - The `:218-219`-style docstring problem **dissolves**: "a smaller amount
     leaves the claim PARTIAL" is now true.
   - Tests, red-first: the new case
     `'a claim can be written off in two deliberate steps until it reaches zero'`
     was written first and failed with `Expected: 200 / Received: 400` on step
     two, before the guard was removed.
   - Three older pins were rewritten because they tested the guard, not the
     behaviour: `:329` became the Idempotency-Key replay test (it had been
     passing for the *wrong reason* — the cap, not the guard), `:359` now
     proves the remaining cap sits inside the posting transaction, and `:385`
     now proves the cap across two steps.
   - Evidence: `supplierRefundClaims.test.ts` 21/21; plus six dependent suites
     (69 tests) and three more (90 tests) green; `npm run typecheck` and full
     `npm run lint` clean. Full suites NOT rerun.
3. **UX-5 / UX-7 wording. — UX-7 RESOLVED 2026-11-26, Gull: Option B
   (دستبرد). UX-5 still open.** The proposed user-facing strings needed Gull's
   wording approval before landing.

   **RESOLVED (2026-11-26, Gull): UX-7 — the Urdu write-off strings now say
   دستبرد (removal from the books) instead of معاف (forgive).** A write-off posts
   Dr 7300 Refund Write-offs / Cr AP; it is an accounting write-down, never
   forgiveness of the claim. Four `lib/l10n/ur.arb` values changed —
   `refundClaimWriteOff`, `refundClaimWriteOffTitle`,
   `refundClaimWriteOffReasonRequired`, `refundClaimWriteOffAdminOnly` — and
   `lib/l10n/app_localizations_ur.dart` was regenerated. English keys are
   untouched. Red-first: `test/features/refund_claim_write_off_urdu_wording_test.dart`
   failed with `refundClaimWriteOff still reads as forgiveness: "معاف کریں"`
   before the change and passes after it (3/3). Five dependent widget/repository
   suites (12 tests) pass; `flutter analyze` reports zero errors and zero
   warnings (18 pre-existing `material.dart` deprecation infos, none from this
   change); `node scripts/l10n-drift.js` exits 0 (gap 3 of cap 60).

   **RESOLVED (2026-11-26, Gull): UX-5 — Option A, build the standalone claim
   screen.** `POST /supplier-refunds/claims` and `createClaim` existed with no
   caller, so the app could not record a claim that had no purchase return
   behind it. The claims screen now carries a "Record refund claim" button,
   gated by `supplier_refunds.create` — the same permission the server route
   demands. It opens `refund_claim_standalone_dialog.dart`: pick the supplier
   through the shared picker, enter the expected amount, confirm the date
   (defaults to today, editable), save. On success the list and the refunds-due
   memo are invalidated.
   - The request carries an `Idempotency-Key` derived from the exact body sent
     (`IdempotencyKeyCache(prefix: 'claim-standalone')`). A retry after a
     timeout replays on the server; editing the amount or date rotates the key
     into a new claim.
   - A zero or missing amount and an unpicked supplier are refused in the
     dialog before anything is sent, so the server's 400 is never the user's
     feedback for an obvious typo.
   - A claim is a receivable memo: it posts no GL and moves no cash. Cash
     appears only when a REFUND_RECEIPT is recorded against it.
   - Five new `refundClaimStandalone*` keys were added to `en.arb` and `ur.arb`
     and the localizations regenerated (`l10n-drift` gap stays at 3 of cap 60).
   - Red-first: `test/features/refund_claim_standalone_create_test.dart` failed
     before the button existed with `Found 0 widgets with text "Record refund
     claim"`, and its three dialog tests could not find "Acme Supplies" until
     the picker was driven correctly. It now passes 4/4 (record, missing
     amount, zero amount, permission-gated hidden). Seven dependent suites
     (32 tests) pass. `flutter analyze` reports only the pre-existing
     `material.dart` deprecation infos; `node scripts/l10n-drift.js` exits 0.
4. **Audit-artifact policy.** The generator is a test side-effect; the JSON/PNG
   delta is date-only (two JSON lines, nine glyphs). The preferred fix is a
   deterministic test clock; `.gitignore` alone, `assume-unchanged`, and
   commit-once are not accepted as recurring-churn fixes. Gull selects the policy.

   **RESOLVED (2026-11-26, Gull): Option B — the capture date is an input, and
   the rule is written down.** Gull rejected a test-global fixed clock, because
   the audit tests do not control every place the date is read. `SalaryPayDialog`
   calls `DateTime.now()` directly, so faking the clock would need production
   code changes, and a test-wired clock would leak into unrelated suites. Option
   B fixes the one real leak and freezes the rule instead.

   **The rule.** An audit capture test must RECEIVE its date. It must not read
   the real clock, and it must not rewrite a real-clock label after the fact.
   A widget that needs a fixed date takes it as a constructor parameter that
   defaults to today; the app keeps the default and the test passes the fixed
   date.

   - `SalaryPayDialog` gained `initialPaymentDate` (`DateTime?`, defaults to
     `DateTime.now()`). Nothing else in production changed, so the app behaves
     exactly as before. `employees_screen.dart`, `employee_detail_dialog.dart`,
     `payments_screen.dart` and `showSalaryPayDialog` are untouched.
   - `test/features/accounting_report_regressions_test.dart` now passes
     `auditStableDate` into the dialog and **the label-rewriting step is
     deleted**. Previously the test replaced today's label with the frozen
     string, so it was stable by lookup, not by rule: it hid a real regression
     in that label and depended on the machine date never equalling Nov 15,
     2026. The removed code was
     `t == Formatters.date(isoDate(DateTime.now())) ? auditStableToolbarDate : t`.
   - Red-first: `test/features/salary_pay_dialog_fixed_date_test.dart` failed
     with `No named parameter with the name 'initialPaymentDate'` before the
     parameter existed. It now passes, and the pin is date-independent: on the
     frozen date itself the "machine date must not leak" assertion would fail
     loudly instead of passing by accident.
   - Evidence: `accounting_report_regressions_test.dart` 8/8, the new pin 1/1,
     `money_submission_idempotency_test.dart` (the other `SalaryPayDialog`
     caller in tests) 14/14. `flutter analyze` on the three touched files shows
     only the pre-existing `material.dart` deprecation infos after one dead
     import was removed. **No tracked audit artifact changed**, and
     `flutter-salary-carryover-widget.json` hashed `43896a6e…` before and after
     a second full run — byte-stable, as the policy requires.
   - Scope note: the remaining `DateTime.now()` reads in `report_providers.dart`
     and `company_report_screen.dart` are the app's real "today" and are not
     audit captures. They stay. A future audit capture that needs a fixed date
     follows the same rule: pass the date in, never read the clock.

5. **ext4 move.** The NTFS→ext4 move for the repository volume
   (`audit/NTFS-TO-EXT4-PROPOSAL.md`). Operational timing and risk are Gull's call;
   PI's migration plan must not be executed before approval.

   **RESOLVED (2026-11-26): the repo is already on ext4.** Gull reported it;
   it was verified, not assumed. `findmnt -T .` shows `/home` on
   `/dev/nvme0n1p8`, ext4. The old NTFS path no longer exists, and
   `server/node_modules` is on the same ext4 mount. The proposed stall is gone:
   `/proc/pressure/io` `avg300` fell from ~28% "some" / ~8% "full" to 2.81% /
   0.94%. Two differences from the plan are recorded in the proposal file: the
   chosen root is `/home/fawad/minierp`, not the suggested
   `/home/fawad/repos/…`, and `database/` is not in this tree, so the
   "keep the live DB with the tree" risk does not apply here. No audit file was
   deleted; the proposal keeps its original text plus a closure section.

   One loose end was found and fixed during closure: `scripts/check.sh` was
   tracked mode `100644`, so `./scripts/check.sh` exited 126 and only
   `bash scripts/check.sh` worked. Both `AGENTS.md` and the script's own usage
   header call it as `scripts/check.sh`, and two recorded gates had already hit
   exit 126. The mode is now `100755`. CI is unaffected: `.github/workflows/ci.yml`
   does not call the script directly, so no gate changed.

## D29 — Backup hardening: permissions fixed, encryption DECIDED — Option B (2026-11-27 / 2026-11-28)

**Date.** 2026-11-27. **Status.** DECIDED. The permission half was an
architecture call and is implemented. The encryption half was a product call;
Gull chose **Option B on 2026-11-28** and it is implemented. The original
OPEN-DECISION discussion is kept below as written, followed by the decision.

**Context.** The finding tracker row `BK-extra` said backups lack a retention
floor and no physical integrity/perms/encryption proof. Checking it against the
source showed most of that was already done and the row was stale (uploads
snapshot since D7, retention floor 7 daily / 4 weekly, `integrity_check` on every
copy, all tested). The one real gap was **file permissions**: `VACUUM INTO`
inherits the process umask, so on this machine the backup landed `0644` and the
backup directory `0775` — readable by every account on the box.

**Decision taken (architecture, mine by the AGENTS.md split).** The backup
directory and uploads snapshot are `0700`; the database copy is `0600`. The bits
are set with `fs.chmodSync`, so the result does not depend on the umask the
service runs under. A `chmod` failure is logged as a warning and swallowed: a
filesystem without POSIX modes must not turn a good backup into a failed one.
Owner access is unchanged, so pruning, download and delete still work.

**Evidence.** Red-first `server/src/__tests__/backupPermissions.test.ts`: failed
with three offenders (`backups mode=775`, `.db mode=644`, `.uploads mode=775`),
passes after the fix. Six backup suites / 45 tests green. `npm run typecheck`
clean; eslint clean on both touched files.

**OPEN-DECISION — must backups be encrypted at rest?** Not implemented. A backup
is a full copy of the books, and retention leaves copies on disk for weeks and
copies them to other drives, so an unencrypted dump is the softest copy of the
data. It also affects the restore path and the operator's key handling, and the
trade-off is Gull's to own. Options:

- **A — No encryption.** Accept it. `0600` permissions are the only control.
  Simple to operate; anyone with disk access or a copy of the file reads the books.
- **B — Encrypt the database copy only.** Wrap the `.db` in an encrypted
  container after `integrity_check`; restore needs a passphrase. Protects the
  biggest file; the uploads snapshot stays readable.
- **C — Encrypt the whole backup (database plus uploads).** Strongest; the restore
  runbook and `backupVerifySnapshot` change, and losing the key loses every backup.

**Status check (2026-11-27).** Gull read all three options and asked to **keep
this item open** and decide it "later at some stage". No option is chosen, nothing
is implemented, and the current behaviour stays as decided above (plain copies,
`0700`/`0600` permissions only). This remains an **OPEN-DECISION** for Gull; the
options above stay as written so nothing is lost. A coordinator recommendation was
given with the explanation — **B** as the balance of protection against speed and
key risk, **C** only if private photos or scans are also stored in the system —
and is recorded as advice, not a decision.

**DECISION (Gull, 2026-11-28) — Option B, database copy only.** Wrap only the
`.db` copy in an encrypted container after `integrity_check`. The uploads
snapshot stays plain. Restore needs a passphrase.

**What was built (architecture, mine by the AGENTS.md split).**

- **Key:** `BACKUP_ENCRYPTION_KEY`. The server and every operator script read
  the same value, so one setting covers the scheduler, `npm run db:backup` and
  the restore tools.
- **Rule when no key is set:** the backup is still taken, as a plain `.db`, and
  the server logs `NOT encrypted: BACKUP_ENCRYPTION_KEY is not set`. A missing
  backup is worse than an unprotected one, so a deployment that has not set the
  key is never worse off than before — but it is never silently unprotected
  either.
- **Rule when encryption fails:** fail closed. The partial container and the
  plain copy are removed and the backup returns no file (route 500). An
  unencrypted copy must not survive a request for encryption.
- **Format:** AES-256-GCM container, magic `ERPENC01`, fresh random salt per
  file, chunked I/O, `0600`. One implementation (`server/scripts/lib/backup-crypto.js`)
  shared by the server and the CLI, so a file written by one is readable by the
  other.
- **Tools:** `npm run db:decrypt` writes a plain database from a container and
  verifies it; `verify-backup.js` and `restore-smoke.js` accept `.db` and
  `.db.enc` and exit 1 when the key is missing for an encrypted file.
- **Key loss is permanent and is in the runbook:** `server/.env.example` and
  `server/README.md` both say there is no back door, and that rotating the key
  does not re-encrypt old backups.

**Evidence.** Red-first `server/src/__tests__/backupEncryption.test.ts`: 3 of 6
cases failed before the implementation, 6/6 green after. Nine backup suites /
61 tests green. Manual end-to-end smoke on a real dev-db copy: with a key the
CLI writes `erp-backup-*.db.enc` (`ERPENC01`, `0600`, no plain leftover),
`verify-backup` and `restore-smoke` pass, `decrypt-backup` exits 0 on the right
key and 1 on a wrong key or a missing key; without a key the CLI writes a plain
`.db` and prints the warning. `npm run typecheck`, `npm run build` and eslint
clean on all touched files.

**Note (pre-existing, not caused by this change):** snapshots leave 0-byte
`-wal` and `-shm` sidecars beside the backup file. The encryption path now
removes them; the plaintext path is untouched and remains as it was.

## D30 — Production overhead settlement: DECIDED — Option A implemented (2026-11-27)

**Date.** 2026-11-27. **Status.** DECIDED (Option A) and implemented; the
discussion text below is kept as written, the decision follows it.

**What Gull said.** The overhead he enters on a production run (labour tankhwa,
electricity, gas) is always paid — usually at month end. In his view it should
not read as owed money; the cost is settled when the run is completed.

**What the code does today (verified, not assumed).**

- Production capitalises the overhead into the product: the pool sent to the
  stock batches is `consumed materials + overhead` (`Production.ts`,
  allocation by relative sales value), so the item's unit cost already includes
  the labour/electricity/gas. This is the purpose Gull built the feature for.
- The credit side of that capitalisation is 2200 `Accrued Production Overhead`
  (`Production.ts:393`), posted only when `overhead_cost > 0`.
- **Nothing ever debits 2200.** There is no payment screen for it and no manual
  journal-entry screen anywhere in the app, so the box grows forever. This is the
  real gap Gull reacted to.

**Why the date matters (the coordinator's position, for the discussion).**
There are two dates: when the cost is *used* (production day) and when cash
*leaves* (tankhwa/bill day, month end). The cost belongs in the product on the
production day; the cash moves later. Posting cash out on production day would
date the money before it moved, which the app's cash-timeline guards exist to
prevent, and one monthly bill settles many runs. The accrued box is the bridge
between the two dates and returns to zero when paid (`Dr 2200 / Cr cash`).

**Options on the table (at discussion time; A was then chosen — see the
decision below).**

- **A — Add "Settle overhead".** At month end, pay an amount against 2200
  (`Dr 2200 / Cr cash`). The box empties; item costs stay correct. Small,
  red-first feature; no change to how production posts.
- **B — Change production to settle immediately.** Cash posts on the production
  date. Rejected on the facts above unless Gull still wants it.
- **C — Do nothing.** Leave 2200 as a permanent memo. Not viable long term: it
  grows forever and misstates what is actually owed.

**Next step.** Gull to discuss and pick. No code has been changed for this item.

**DECISION (2026-11-27) — Option A, implemented.** Gull chose **A — "Settle
overhead"** and answered the three product questions:

- **Q1** — Cash or Bank is chosen per payment. *(agreed)*
- **Q2** — The amount is free text; one combined payment or one bill at a time.
  *(agreed)*
- **Q3** — **Option B**: paying more than the accrued box is allowed. The
  accrued part clears 2200; the excess books as a normal expense. *(chosen)*

**What shipped.**

- `POST /api/accounting/overhead/settle` (permission `accounting:update`,
  sensitive-operation limiter, **mandatory `Idempotency-Key`** with scope
  `accounting.overhead.settle`). Body: `settlement_date`, `amount`,
  `payment_method`, optional `reference_note`.
- Posting, inside one transaction, after the document row exists:
  `Dr 2200` for `accrued_amount`, `Dr 6000` for `excess_amount`,
  `Cr cash/bank` for `amount_paid`; then the cash-timeline guard runs, so a
  payment that would push cash negative on that or any later day is refused
  with 409 and nothing is written. A closed period is refused by
  `postEntry`'s existing period check.
- `accrued_amount = min(amount, owed as of the settlement date)`,
  `excess_amount = amount − accrued`. Only the excess is a new expense: the
  accrued part already sits inside the item's stock value, so expensing it
  again would double-count the cost.
- New table `overhead_settlements` (migration
  `add-overhead-settlements.sql`, registered in `config/database.ts`), numbered
  `OHS-YYMM-NNNNN` from the shared atomic counter.
- Flutter: **"Settle overhead"** button on the Manufacturing toolbar (shown
  only with `accounting:update`), dialog with date, amount, Cash/Bank, note;
  l10n keys in `en.arb` and `ur.arb`.
- Red first: `server/src/__tests__/overheadSettlement.test.ts` (8 cases —
  keyless refusal, bad method, non-positive amount, over-payment split,
  plain settlement, keyed replay, cash-timeline refusal, closed period) all
  failed with 404 before the route existed. `test/features/production/
  settle_overhead_test.dart` drives the dialog.

**Out of scope, deliberately.** No void/reversal of a settlement is shipped;
if Gull wants one it follows `docs/REVERSAL-RULES.md` in its own change.

**Follow-up: the three `fallow` findings D30's push introduced (2026-11-28).**
The D30 push (`64da45f`) turned the `fallow` CI job red with three findings in
code this feature added. All three are now resolved.

1. `accountingService.ts:864 postOverheadSettlementEntry` — "unused class
   member". **False positive, baselined.** The method has a real caller at
   `models/OverheadSettlement.ts:102` and its body executes (Istanbul statement
   hits = 5 on lines 877–919). The cause is the one already recorded in D14:
   `unused-class-members` cannot resolve an owning class exported as
   `export default AccountingService;`, and it does not follow static-method
   calls across files; fallow's own trace attributes the members to a
   pseudo-class literally named `default` and says the verdict "depends on
   cross-file member-access resolution". I reproduced this in isolation with
   three files (`accountingService.ts` + `OverheadSettlement.ts` + any entry):
   the call at line 102 is not counted. I falsified every other hypothesis
   (call shape, closure / transaction nesting, default vs named import, caller
   directory, entry-glob membership, file reachability, member count, caller
   count, coverage / `fnMap`, doc comments, name collisions, `node_modules`
   presence, config): none is the cause. Resolution matches the 24 other
   `accountingService` static methods already baselined: a new
   `unused-class-member:...:AccountingService:postOverheadSettlementEntry`
   entry in `audit/fallow-baselines/dead-code.json`, exactly as D14 chose
   (baseline, not a suppression comment).
2. `accountingController.ts:380 settleOverhead` — 18 cyclomatic / 16 cognitive /
   86 lines. **Fixed by extraction, no behaviour change.** Validation moved to
   `parseSettleOverheadBody` and the mandatory-key block to
   `beginSettleOverheadIdempotency`; both send their own 400 and return `null`,
   so the endpoint branches once per helper. Fallow now reports zero complexity
   findings for the file; the 8 `overheadSettlement.test.ts` cases still pass
   unchanged.
3. `overheadSettlement.test.ts:117` — a 162-line `describe`. **Fixed by
   splitting** into four top-level blocks (request validation, posting, guard
   refusals, idempotency), each with its own `beforeAll`, largest now 65 lines.
   Test order is preserved (validation → posting → refusals → idempotency), so
   the replay case still sees the three settlements it counts.

Evidence: `npx fallow@3.34.1 audit --base 64da45f~1` → "No issues in 40 changed
files", exit 0; `scripts/check.sh --quick` → exit 0.

**Side fix found while building this.** `RepositoryClient.post` /
`postRaw` / `postEnvelope` passed `options: null` when a request had no
headers; dio 5.11's `request()` then wraps a null `Options` and throws
`type 'Null' is not a subtype of type 'Object'`, and every such POST surfaced
as "Unexpected network error". All three now pass a typed `Options`.

## D27 — The PR #6 (stock S-2) review: correction trail (2026-11-16)

**Date.** 2026-11-16. **Status.** DECIDED (review discipline; no product call).

**Context.** GLM filed a read-only review of PR #6 (stock S-2 @ `819034da`) and
labelled several claims "confirmed"/"pre-existing". The coordinator read the
source graph and corrected them, invoking D22 (no "pre-existing" label without a
clean known-good baseline). The review is at
`/home/fawad/logs/pr6-stock-s2-readonly-review.md` (v2). **v1 must not be
propagated.**

**Corrections, each re-verified against the `819034da` tree.**

1. **Both allocators do not run in one request.** Flag-ON **returns**
   `consumeBatchesByLocation` (`StockMovement.ts:1355`); flag-OFF calls
   `consumeLegacyStock` (`:1413-1418`). The commit's "2 pre-fix red (flag-OFF) +
   2 green flag-ON controls" is therefore **coherent**; four red is not implied.
   The review's "four red" claim is withdrawn.
2. **No opposite inner-bin guard.** `consumeBatchesByLocation`'s final guard
   checks `remaining` across **batches** (`:315-321`), not the inner
   `batchRemaining` bin remainder. The review's "the flag-ON path has the
   opposite inner guard" claim is withdrawn.
3. **F2 arithmetic.** master 10, one bin physical 4, sell 6 → master 4, bin 0,
   **diff 4**; the gap pre-existed the sale. The review's "bins drift six below
   the master" is withdrawn. The remaining question (report the legacy drain's
   under-coverage, reconcile, or clamp) is a product choice routed to PI for a
   test, not a confirmed defect.
4. **F1 fixture was invalid.** A trigger maintains
   `quantity_available = MAX(0, quantity_physical − quantity_reserved)`
   (`add-batch-location-model.sql:88-105`), so `physical=0, available=5` is
   unreachable. The valid, reachable fixture is a `DAMAGED` bin with
   `physical=5, reserved=0` (`DAMAGED` is a real status in
   `utils/batchStatus.ts`). The finding — the legacy predicate omits the
   `status_override` filter the flag-ON predicate applies — survives on that
   fixture and is routed to PI.
5. **"Pre-existing" label removed** (D22). Also, `quantity_available > 0` **does**
   account for reservations, so the review's reservation claim was overstated;
   it is now a flag-parity hypothesis, not a confirmed defect. The S-1 release
   issue stays separate.

**Rule reinforced.** A read-only review states hypotheses with file:line and a
reachable fixture; it does not use "confirmed" or "pre-existing" without a run
(a clean baseline for the latter). Hypotheses go to PI for test-only
reproduction.

**No stock code changed. No test was run** (PI holds the full-suite slot).

## D28 — Gull's R1 / R2 / R4 calls on the BUG-013 legacy consume (2026-11-16/17)

**Provenance.** Recorded from PI's transcription
`/home/fawad/logs/gull-decisions-r1r2r4.md` ("Source: Gull, direct answer in
session", dated 2026-11-16), per coordinator msg_884fbdd0378c. Evidence base:
`819034da`; triage snapshot `d687e6bd` (branch `triage/r1r2r4-819034da`,
`/home/fawad/logs/triage-final.log`, `/home/fawad/logs/triage-r1r2r4-report.md`).
**Status.** DECIDED by Gull (product owner). Implementation NOT started; the
coordinator routes it.

**Gull's decisions, verbatim (owner voice).**

- **R1 (non-ACTIVE/DAMAGED stock on the legacy path).** "Damaged items **can
  be sold**, as scrap or at a reduced price. The sale is **allowed**, but the
  user must get a **warning / notification**." The legacy path "must NOT
  silently refuse, and must NOT silently sell with no signal. It sells and
  reports."
- **R2 (bins under-cover the master; no `locRemaining` guard).** "**Warn the
  user about the available quantity.**" The legacy path "keeps its clamp
  behaviour, and adds a warning that says the available quantity was less
  than requested" — choice (c) **clamp and warn**, "not refuse, not
  reconcile".
- **R4 (fully reserved bin on the legacy path).** "The old way (OFF) **must
  respect the promise** (the reservation)." The legacy predicate "must stop
  draining a bin whose free quantity is 0" — a **correctness fix**, "not a
  warning".

**Scope caveats (coordinator msg_884fbdd0378c; GLM recording, not
interpreting).**

1. The R1 permission covers **DAMAGED only**. It does **not** generalize to
   HALTED, EXPIRED, BLOCKED, QUARANTINED or REJECTED; their legacy-path
   behaviour is **undecided** until Gull says otherwise.
2. The R2 warning reports the **shortfall** (available vs requested). It is
   **not** a licence to oversell; the sale still clamps at what the bins
   hold.
3. All three calls address the **legacy (flag-OFF) consume path only**. The
   flag-ON behaviour (which refuses non-ACTIVE with 400) is **unchanged**
   unless Gull decides otherwise. flag-OFF-vs-both scope is explicit here.
4. The **wire shape** of the warning payload is an **architecture** call and
   stays with the agent, following the ACCT-006 precedent ("flags + warns
   instead of refusing", `StockMovement.ts:1448-1457`, returns
   `backdatedBeforeReceipt` / `firstReceiptDate` for the caller's warning
   text) — that precedent is PI's citation in the source file.
5. The R4 triage tests at `d687e6bd` are **characterization** tests pinning
   today's behaviour; they are **not** corrected-semantics regression tests
   and will need updating when the fix lands.

**Owner vs agent attribution.** Decisions: Gull (quoted above). Triage facts
("today's behaviour"): PI's probe at `d687e6bd`. Precedent/shape suggestion:
PI. This record and its scope caveats: GLM per the coordinator's instruction.

**Not done.** No production code changed, no parity fix shipped, no full
suite run; implementation and its red-first tests are not started.

## D28a — Amendment: R1/R2/R4 scope answered — option B, BOTH flag states (2026-11-17)

**Provenance.** Gull answered the open scope question (which flag states the
R1/R2/R4 decisions apply to). Recorded from PI's implementation brief
`/home/fawad/logs/r1r2r4-implementation-brief.md` — "Scope — ANSWERED by Gull:
option B, BOTH STATES" — relayed by the coordinator (msg_2834f953b232: "PI
reports Gull chose B BOTH states for damaged-sale warning"). Gull's verbatim
decision quotes are in D28 and re-quoted verbatim in the brief §1
("damage items can be sell as scrape or in reduced price. they can be sold
but with warning or notification." / "Sould warn the user about the available
quantity." / "the old way should respect the promise.").

**What option B means (recorded from PI's brief, attribution PI — stock/server
design owner).** R1/R2/R4 apply in **both flag states**, not only the legacy
flag-OFF path: the flag-ON sellable predicates must also accept `DAMAGED`, and
the ON path must emit the warning. Per the brief's triage: R4 is already
correct on flag ON; R1 is not (flag ON refuses damaged today), so R1 genuinely
needs an ON change.

**Caveats carried over unchanged from D28.** DAMAGED only — EXPIRED is
refused (the brief's R1-c case: "Gull did not authorise expired"); the R2
warning reports under-coverage and is not an oversell licence nor an
accounting/closed-period bypass (brief I4/I5); the wire shape stays an
architecture call (`warnings: string[]` per the coordinator's resolution,
msg_884fbdd0378c).

**Status.** DECIDED by Gull (scope). Implementation is PI's stock/server work
on `fix/r1r2r4-warn-reserve` (off `819034da`), with the brief §5 red-first
regression specifications; the brief itself ran **no tests and changed no
production code**. GLM records this decision only; the gate candidate
`0186b8d9` is untouched.

## D28b — R4 clarification: reservations honoured through the fallback too (2026-11-17)

**Provenance.** Recorded from PI's implementation brief
`/home/fawad/logs/r1r2r4-implementation-brief.md`, §1a "Architecture
resolutions (coordinator, 2026-11-16)", item 6, relayed by the coordinator
(msg_60183552f03f: "R4 e fallback clarification"). This is a settled
**architecture** resolution (coordinator), sitting under Gull's product
decision D28 ("the old way should respect the promise") — it is not a new
product call.

**What it settles.** R4's reservation cap applies **through the legacy
fallback path too**, not only on the first bin pass. A fallback bin pick that
ignores reservations would drain promised units even though the first pass
honoured them. Combined with brief I5: each take is capped to the bin's
available (physical − reserved), not merely a `>0` filter.

**Status.** SETTLED (architecture). Implementation is PI's stock/server work
on `fix/r1r2r4-warn-reserve`. GLM records the decision only; the gate
candidate `0186b8d9` is untouched. UI note: the Flutter client currently has
**no** `warnings` parsing anywhere in `lib/` (grep: 0 hits), so the R1/R2
warning strings will not surface in the UI until a client integration is
planned — routing question raised, no code written.

## D28c — correction: the two-commit split proposal was NOT proven independent (2026-11-17)

**What was claimed.** GLM's migration-128 architecture review
(`/home/fawad/logs/glm-cross-review-migration128.md`, finding F-C) proposed a
two-commit split — migration/replay commit (SQL + `database.ts` +
`idempotency.ts` + `InvoiceCreationService.ts`) separate from the stock-
precision commit (`StockMovement.ts` + `batchLocationWarningPrecision.test.ts`)
— and stated both orders compile and neither commit hides the other's
behavior.

**What is now known.** PI's targeted verification (17 targeted tests + full
suite 32/32 suites, 333/333 tests, green) proved the split source is **not
independent**: GLM's earlier claim of a proven independent split is
**RETRACTED**. Gull chose **ONE atomic commit** carrying source + direct
tests together.

**Corrections that follow.**
- The F-C "verified feasible, both orders compile" language in the
  migration-128 review file described a source-reading hypothesis, not a
  proven property; it did not survive PI's actual test run.
- Publication decisions are unaffected: no split was ever published; both
  publication candidates (`0186b8d9`, `52447ccc`) remain frozen and untouched.

**Status.** DECIDED by Gull (msg_22e79f3bbb63): one atomic commit (source +
direct tests). Recorded as a correction to GLM's own review claim; lesson:
compile-order reasoning is not evidence of behavioral independence — only the
targeted tests establish that.

**D28c provenance addendum (2026-11-17).** PI retracted the dependency-
independent-split claim in msg_d46e4e3f73ea, independent of and consistent
with Gull's decision recorded above: PI's own targeted verification showed
the split source was not independent. The final atomic commit is
`7416280e` (`fix/r1r2r4-warn-reserve`), currently under PI's exclusive full
server gate. GLM's read-only final review of that commit:
`/home/fawad/logs/glm-cross-review-migration128-final.md`.

## F3 — refund-claim void money-dating: DECIDED by Gull (2026-11-17, msg_ca9008067d4f)

**Decision (Option A as framed in the owner note):** an existing VOID is a
correction of an incorrect receipt entry. Both the GL and the supplier ledger
date the reversal at the **ORIGINAL RECEIPT DATE**. The audit trail is
preserved and the existing period lock is respected: a closed-period ordinary
void is **BLOCKED**. A later actual cash return belongs to a separate reversal
workflow and is NOT part of this fix. Controlled prior-period correction
remains a separate mechanism.

- Provenance: Gull msg_ca9008067d4f; corrected owner note
  `/home/fawad/logs/f3-money-dating-owner-decision.md`; verified mixed
  behavior at SupplierRefund.ts 372/387/401 (commit `7416280e`).
- Implementation: assigned to PI on a fresh branch — SupplierRefund.ts + F3
  server regressions, real-HTTP red-first (as-of/date, closed-period guard,
  cash guard, invariants A–J), revert-proof.
- Status: **DECIDED (2026-11-17) → FIXED** (updated 2026-11-26). The earlier
  "implementation-pending / NOT FIXED until evidence" status is superseded: the
  fix landed in `e301300`, merged via PR9 (`29457260`, 2026-11-18), and the F-3
  case runs unparked and green (re-run 2026-11-26: 3/3). The last money path
  still dating a counter-entry "today" — `PurchaseReturn.voidReturn`'s
  `CREDIT_NOTE_VOID` ledger row — was aligned on 2026-11-26 under this same
  Option A decision, red-first (see OPEN-DECISION item 1 for the evidence).
- Scope guards: no new current-date reversal feature/UI; existing tested
  candidates PR4/PR7/PR8 stay frozen.

## F3 test-file ownership: CONFIRMED by Gull (2026-11-17, msg_065193806caa)

- **PI owns:** the SupplierRefund.ts fix + NEW dedicated F3 regression
  tests (fresh branch).
- **GLM alone owns:** the existing
  `server/src/__tests__/moneyPathFindingsRed.test.ts` on the GLM line.
  PI must not edit the existing GLM test.
- **Unpark rule:** the F-3 `it.failing` case is NOT unparked on any branch
  that lacks the fix. Unpark only after that branch actually contains the
  reviewed fixed commit through approved integration AND the regression is
  observed passing normally. When the marker is edited, the pending-decision
  comment in the file header must be updated accurately. No concurrent
  edits.
- **Frozen candidates:** PR4/PR8 stay frozen until integration is
  explicitly sequenced. No silent cherry-picks, no force pushes.
- Routine file-ownership questions no longer need Gull; ready/merge remain
  human-only; no full test reruns unless an actual change/risk warrants.

- **CORRECTION (2026-11-18, PR10 post-merge gate count comparison):** the
  2026-11-18 post-merge gate report for PR10 (`d3a35510`) compared its server
  result (290 suites / 2328 tests passed) against a WRONG pre-PR10 baseline of
  "282 suites / 2311 tests (+8 suites, +17 tests)". Verified authoritative
  pre-PR10 baseline is **289 suites / 2315 tests**, from PI's own post-PR9
  main CI server job (run 44219220758, job 134516633244, at `29457260`):
  "Test Suites: 289 passed, 289 total / Tests: 2315 passed, 2315 total".
  Correct delta: **+1 suite, +13 tests** (PR10's
  `stockBalancesExtensionParity.test.ts`). The 288/2311 figure was the GLM
  PR7-era gate at `91df221c` (retained log
  `/home/fawad/logs/gate-91df221c/check-full.log`); PR9 then added the
  supplier-refund-void suite (+1 suite, +4 tests) before PR10. The gate
  results themselves (GATE_EXIT=0, all pass) are unaffected — only the
  comparison in the report was wrong. Evidence: PR10 gate log
  `/home/fawad/logs/pr10-merge-d3a35510-gate.log` (290/2328).

- **CORRECTION (2026-11-21, PR49 owner-withdrawal void bin restore, `91ad690c`):**
  two errors in the PR49 report are corrected here; neither changes the fix or
  its verification. (1) **Count overstated:** the report claimed "31 suites /
  356 tests". That figure was the sum of per-batch counts from several separate
  `jest` invocations, not one verified run. The exact combined command over the
  30 affected files gives **30 suites / 353 tests passed**, independently
  confirmed by the coordinator on clean head `91ad690c` (log
  `/home/fawad/logs/pr49-30suite-coordinator-verify-20261121.log`). The earlier
  overstatement is withdrawn. (2) **Wrong file path:** the PR body said the fix
  changed a call site in `server/src/models/StockMovement.ts`. `git diff
  origin/main` shows that file is **unchanged**; the only production change is
  in `server/src/models/OwnerWithdrawal.ts` (`restoreConsumption` now calls
  `StockMovementModel.mirrorBatchLocationDelta` for the restored batch). An
  earlier attempt at the shared `recordMovement` call site was reverted because
  it double-counted transfer-void and other paths that maintain their own bin
  rows. Red-first evidence is unaffected: `ownerWithdrawalVoidBinRestore` fails
  on the pre-fix code and on a fix-only revert, and passes with the fix.

## DECIDED — owner-withdrawal documents created or edited before migration 134 (2026-11-21)

**PR #50** (`fix/owner-withdrawal-repeat-edit-void`, head `ac32089e`).
**Decision by Gull:** do not backfill and do not change runtime behaviour for
these old records. The dev database is disposable and its records are test data.

- **Why this is needed.** Migration 134 gives each owner-withdrawal document a
  live consumption ledger (`owner_withdrawal_consumption`, plus `consumption_id`
  on `owner_withdrawal_bin_consumption`). A document posted **before** 134 has
  no ledger row and no lot id on its draw row. Its reversal therefore falls back
  to the outbound `stock_movements` rows.
- **Exact limitation 1 — a pre-134 edit poisons history, so VOID can fail too.**
  If such a document was **edited before 134**, its superseded outbound rows
  are still present and no new lot was recorded. The fallback cannot tell a
  live line from a superseded one, so it reverses the **summed** outbound
  rows. On void that sum exceeds what the batch actually holds (4 superseded
  + 5 live = 9 against a batch of 10 holding 5), so the INV-21 CHECK
  `quantity_remaining <= quantity_original` rejects the UPDATE and the void
  returns **HTTP 500**. The same sum is what a **further edit after the
  upgrade** reverses, so that edit fails the same way; on a batch with enough
  headroom it succeeds but restores too much. An earlier version of this note
  claimed void was correct for such documents. That was wrong: for a pre-134
  edited document, void fails exactly like the next edit does.
- **Exact limitation 2 — a 133-only draw with named bins voids into DEFAULT.**
  A document posted after migration 133 but before 134 has bin draw rows in
  `owner_withdrawal_bin_consumption` with `consumption_id` NULL, and no
  `owner_withdrawal_consumption` lot. Because the fallback
  (`getConsumptionFromHistory`) produces lots with no bins, the reversal never
  consults those 133 draw rows; the `legacyBinStmt` lookup is only reached when
  a 134 lot row exists. The units are therefore returned to the warehouse
  **DEFAULT** bin instead of the named bin that lost them. Batch totals are
  right and no CHECK fails, so the void returns 200 with stock stranded in the
  wrong bin. This is the same defect PR #49 fixed for post-133 documents, still
  present for documents that straddle 133 and 134.
- **What is unaffected.** A pre-134 document that was never edited voids
  correctly on batch totals, and only limitation 2 can apply to it. Documents
  created or edited under 134 always have a lot, so neither limitation applies.
- **Why no repair.** The active lines of a pre-134 edited document are not
  recoverable from the recorded data, so a backfill cannot be derived and a
  runtime guess would be unsafe on real stock.
- **Why this is acceptable.** No real production deployment occurred before
  migration 134, so no live document can be in that state. The dev database
  (`database/erp.db`) will be refreshed, which removes every legacy row. No
  legacy backfill is planned.
- **Scope.** Comment-only correction to migration 134 and
  `server/src/models/OwnerWithdrawal.ts`. No logic change, no test change, no
  schema change. PR #50 stays a draft.
- **Scope (PR #51, docs-only).** Comment and decision-record correction only
  (`server/src/migrations/134_owner_withdrawal_consumption.sql`,
  `server/src/models/OwnerWithdrawal.ts`, this file). No logic change, no test
  change, no schema change, no backfill.

## DECIDED — batch truth is the whole stock count for batch-managed items (2026-11-22)

**Decision by Gull.** Every item is tracked in a batch. Therefore, for any
item and warehouse, `stock_batches` is the **full** stock count and
`stock_balances.quantity` must equal the sum of the batch quantities. An
unbatched residual is **not** preserved: it is drift, and the reconciliation
route must remove it.

- **Scope.** `POST /api/inventory/batch-reconciliation/correct` sets
  `stock_balances.quantity` to the sum of `stock_batches.quantity_remaining`
  for the item and warehouse. It does not move the mirror by the correction
  delta.
- **Why the delta was wrong.** A delta keeps whatever residual the mirror
  already had. Example: the mirror holds 50 and the batch total is 10. A
  correction to 6 returned HTTP 200 but left the mirror at 46. The mirror never
  converges on the batch truth.
- **Why the delta also failed on legitimate input.** Example: the mirror holds
  3 and the batch total is 10. A correction to 0 applied a delta of -10. The
  update left `quantity = -7`, and the INV-21 CHECK `quantity >= 0` raised
  HTTP 500 on a correct operator action.
- **Out-of-range physical counts.** A physical count above
  `stock_batches.quantity_original` now returns HTTP 400 with a clear message.
  It does not reach the DB CHECK, which raised HTTP 500. The route writes
  nothing in that case.
- **Consequences.** Where a mirror and its batches disagree, the reconciliation
  now shrinks or grows the mirror to the batch sum. The existing
  `runStockCoverageReconciliation` startup repair uses the same rule: it trims
  batch over-coverage and mints a RECON batch for under-coverage. The two agree.
- **Unchanged.** `feature_batch_locations` stays default OFF, both stock stores
  (`batch_stock_by_location` and `stock_balances`) still receive ungated writes,
  and migration 127 is not renamed or touched.
- **Reference.** PR #40 follow-up draft. Confirmed defects 1, 2 and 3.

### Mirror-only resets are not stock movements (2026-11-22)

**Clarified by Gull.** `stock_balances` is a derived mirror of the batch rows.
The batch sum is the full physical truth. Therefore a reset of a stale mirror
is counter repair, and **not** a stock movement.

- **Example.** The mirror holds 50 and the batch total is 10. A correction to 6
  writes a batch delta of **-4**. The mirror moves by **-40**, from 50 to 6.
  Only the -4 is a real stock movement.
- **Rule.** Do not post an extra GL or journal adjustment for the -40
  mirror-only delta. The single reconciliation movement represents the -4. The
  mirror reset is carried by the same movement, because the mirror is derived.
- **Pinned by test.** `server/src/__tests__/batchReconcileBatchTruth.test.ts`,
  "the movement and its GL entry record the real -4 batch correction, never the
  -40 stale-mirror repair". It asserts one movement of -4 and no new journal
  entry for the mirror delta.
- **Current fact, not a new policy.** The route inserts its `stock_movements`
  row directly and never calls the GL posting path, so the movement carries
  `financial_value = 0` and `journal_entry_id = NULL`. That is pre-existing
  behaviour on `origin/main`, not introduced by PR #52. The test pins it as it
  is. Posting GL for a real batch correction is a separate decision and stays
  open.
- **Do not change without Gull.** This policy is not to be altered without an
  explicit decision from Gull.

### A real count change needs a reason and follows the write-off accounting (2026-11-22)

**Decided by Gull.** When a reconciliation changes the real batch quantity, the
user states WHY. The change is a loss (or a gain), not a silent edit.

**Request contract** — `POST /api/inventory/batch-reconciliation/correct`:

| Field | Required | Meaning |
|---|---|---|
| `batch_id` | yes | Batch to correct. |
| `location_id` | yes | Bin in the batch's own warehouse. |
| `new_quantity_physical` | yes | Counted quantity. Must not exceed `quantity_original`. |
| `reason` | **yes** | 1–500 characters. Stored on the movement and the journal line. |
| `gl_account` | no | A 7200-family loss account. Default `7200`. |

**Response** now also returns `reason`, `gl_amount` and `journal_entry_id`.

**Accounting.** The route reuses the existing write-off flow. It does not
introduce a new mapping:

- A **removal** posts Dr `<7200 family>` / Cr `inventory_asset`, at the batch's
  own `unit_cost`, for the absolute real delta. `7200` carries the text code
  `inventory_shrinkage`; `7202` carries `damaged_goods_loss`.
- An **addition**, a zero delta, or a zero unit cost posts nothing. There is no
  loss to value.
- The movement keeps `movement_type = 'ADJUSTMENT'`, gains
  `reference_doctype = 'BATCH_RECONCILIATION'`, and records
  `[BATCH_RECONCILIATION] reason=… batch=… old -> new`.

**The stale mirror is never a loss.** The mirror reseat is data
synchronization. With mirror 50, batch 10 and a correction to 6:

- the movement quantity is **-4**, never -44 or -40;
- the journal amount is `4 × unit_cost`, never `44 × unit_cost`;
- exactly **one** journal entry is written.

**Validation.** A missing, empty, blank or over-500-character `reason` returns
HTTP 400. So does an unknown or non-7200 `gl_account`. Both write nothing. The
precision guard (below) still runs first.

**Do not change without Gull.** This rule is not to be altered without an
explicit decision from Gull.

### Guard tolerance follows the persisted precision (2026-11-22)

- **Problem.** The guard used a fixed `+ 0.0005` slack. That is wider than the
  smallest difference the engine can tell apart: the columns are
  `DECIMAL(15,3)`, so the step is `0.001`.
- **Impact.** `quantity_original = 5` accepted a request of 5.0001 through
  5.0005. The sum then reached the batch master and the CHECK
  `quantity_remaining <= quantity_original` raised HTTP 500. Requests of 5.0009
  and above were already rejected with 400.
- **Fix.** Both the per-bin guard and the summed guard now compare a
  ceiling at the persisted precision (`ceilQty`, built on `qtyEpsilon(3)`).
  Any value the CHECK would reject is rejected as HTTP 400 before writes.
- **Not a loosening.** Exact values still pass: `5 → 5`, and `4.9999 → 5`
  (a count below the original). The guard now agrees with the database instead
  of approximating it.

## D31 — One stock source: retire the legacy columns now (2026-11-28)

**Status:** DECIDED by Gull.

**Context.** The MiniERP has no production installs. Every database in use
holds dummy or test data, and `database/erp.db` is disposable. The earlier
8.6 gate treated the live databases as if they held real stock. They do not.

**Decision.** Move to one stock source now:

- `batch_stock_by_location` (physical, reserved, available per batch per
  location) is the only per-location truth.
- `stock_balances.quantity_physical`, `quantity_reserved` and
  `quantity_available` are the only item/warehouse mirror.
- `stock_balances.quantity` and `stock_batches.warehouse_id` are removed.

**Effect on the Task 8.6 exit criteria.**

| # | Criterion | Status under this decision |
|---|---|---|
| 1 | Flag is on everywhere; seed is `1` | Still required. Becomes a code change, not an operational one |
| 2 | Zero drift on each database | Data check. Waived: there are no production databases. The dev database is rebuilt from migrations |
| 3 | No legacy stock without coverage | Data check. Waived for the same reason. Migration 127 still runs before the drop |
| 4 | No code reads the old columns | Still required. This is the work |

**Order.** Code first, then the drop:

1. Move every reader to the bin table or `quantity_physical`.
2. Remove every direct write to `stock_balances.quantity`; the extension
   mirror (`syncStockBalancesExtension`) already writes the new columns.
3. Remove the flag-off fallback that reads the dropped columns, and seed the
   flag as `1`.
4. Add forward migration `135_drop_legacy_stock_columns.sql` for
   `stock_balances.quantity`. Migration 136 removes
   `stock_batches.warehouse_id` in the same way, after its readers move.
   **Landed:** 135 and 136 both shipped and registered. Every reader and
   writer now uses the bin rows or, for a batch, the warehouse of its
   largest bin. `runBackfillBatchLocations` is deleted.
5. Rebuild the dev database and run the full server suite in both flag modes.

**Still open under D31.** The flag seed in `add-batch-location-model.sql`
stays `'0'`. That file is frozen by its ledgered checksum. Flipping the
default would turn stock reservations on for every new database, which is a
product call. Stock reads no longer consult the flag.

**Constraints.** Migration 127 keeps its name and checksum. No migration is
renamed. No column is dropped before steps 1 to 3 are green.

**Plan and site inventory:** `audit/STOCK-SINGLE-SOURCE-PLAN.md`.
