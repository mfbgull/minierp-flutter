import { localMonthCode } from '../utils/documentNumbering';
import Database from 'better-sqlite3';
import AccountingService from '../services/accountingService';
import { assertCashTimeline } from '../services/cashBalanceGuard';
import { getNextSequenceNumber } from '../utils/sequence';
import { ACTIVE_EXPENSE_STATUS, GL_INACTIVE_EXPENSE_STATUSES } from '../utils/reportSql';
import { BusinessRuleError } from '../utils/businessRuleError';

interface ExpenseFilters {
  category?: string;
  status?: string;
  vendor?: string;
  from_date?: string;
  to_date?: string;
  search?: string;
  page?: number;
  limit?: number;
  sortBy?: string;
  sortOrder?: string;
}

interface CreateExpenseDTO {
  expense_no: string;
  expense_category: string;
  description: string;
  amount: number;
  expense_date: string;
  payment_method?: string;
  reference_no?: string;
  vendor_name?: string;
  project?: string;
  status: string;
  created_by: number;
}

interface UpdateExpenseDTO {
  expense_category?: string;
  description?: string;
  amount?: number;
  expense_date?: string;
  payment_method?: string;
  reference_no?: string;
  vendor_name?: string;
  project?: string;
  status?: string;
}

interface ExpenseCategoryDTO {
  category_name: string;
  description?: string;
  is_active?: number;
}

function generateExpenseNo(db: Database.Database, expenseDate: string): string {
  const date = new Date(expenseDate);
  const monthCode = localMonthCode(date, 'YYMM');

  // EXP-05 (task 5.4): the shared atomic counter replaces the old
  // read-modify-write over MAX(expense_no), which ran outside any
  // transaction and reused numbers after deletion. Callers wrap this in
  // the same transaction as the INSERT. Counters are seeded from existing
  // maxima by migrations/seed-expense-sequence.sql.
  const nextNo = getNextSequenceNumber(db, `EXP_last_no_${monthCode}`);
  return `EXP-${monthCode}-${String(nextNo).padStart(5, '0')}`;
}

function create(db: Database.Database, data: CreateExpenseDTO): number {
  const expenseId = db.transaction(() => {
    const result = db.prepare(`
      INSERT INTO expenses (
        expense_no, expense_category, description, amount, expense_date,
        payment_method, reference_no, vendor_name, project, status, created_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      data.expense_no, data.expense_category, data.description, data.amount, data.expense_date,
      data.payment_method || null, data.reference_no || null, data.vendor_name || null,
      data.project || null, data.status, data.created_by
    );
    const newId = result.lastInsertRowid as number;

    // GL posting happens in update(): Draft rows carry no GL lines
    // (the cash/reconciliation flows exclude Draft too), and the entry
    // is posted only when the expense leaves Draft, matching when the
    // cash effect actually occurs.

    return newId;
  })();
  return expenseId;
}

function getAll(db: Database.Database, filters: ExpenseFilters = {}) {
  const pageNum = filters.page || 1;
  const limitNum = filters.limit || 10;
  const offset = (pageNum - 1) * limitNum;

  let query = `
    SELECT e.id, e.expense_no, e.expense_category, e.description, e.amount,
           e.expense_date, e.payment_method, e.reference_no, e.vendor_name,
           e.project, e.status, e.created_at, u.full_name as created_by_name
    FROM expenses e LEFT JOIN users u ON e.created_by = u.id WHERE 1=1
  `;
  const params: (string | number)[] = [];

  if (filters.category) { query += ' AND e.expense_category = ?'; params.push(filters.category); }
  if (filters.status) { query += ' AND e.status = ?'; params.push(filters.status); }
  if (filters.vendor) { query += ' AND e.vendor_name LIKE ?'; params.push(`%${filters.vendor}%`); }
  if (filters.from_date) { query += ' AND e.expense_date >= ?'; params.push(filters.from_date); }
  if (filters.to_date) { query += ' AND e.expense_date <= ?'; params.push(filters.to_date); }
  if (filters.search) {
    const term = `%${filters.search}%`;
    query += ' AND (e.description LIKE ? OR e.expense_category LIKE ? OR e.vendor_name LIKE ?)';
    params.push(term, term, term);
  }

  // Sort — whitelisted via sqlSanitizer (default matches pre-paging
  // behavior: newest expense first).
  const sortBy = filters.sortBy || 'e.expense_date';
  const sortOrder = filters.sortOrder || 'DESC';

  query += ` ORDER BY ${sortBy} ${sortOrder} LIMIT ? OFFSET ?`;
  params.push(limitNum, offset);

  return db.prepare(query).all(...params);
}

function getCount(db: Database.Database, filters: ExpenseFilters = {}): number {
  let query = 'SELECT COUNT(*) as count FROM expenses e WHERE 1=1';
  const params: (string | number)[] = [];

  if (filters.category) { query += ' AND e.expense_category = ?'; params.push(filters.category); }
  if (filters.status) { query += ' AND e.status = ?'; params.push(filters.status); }
  if (filters.vendor) { query += ' AND e.vendor_name LIKE ?'; params.push(`%${filters.vendor}%`); }
  if (filters.from_date) { query += ' AND e.expense_date >= ?'; params.push(filters.from_date); }
  if (filters.to_date) { query += ' AND e.expense_date <= ?'; params.push(filters.to_date); }
  if (filters.search) {
    const term = `%${filters.search}%`;
    query += ' AND (e.description LIKE ? OR e.expense_category LIKE ? OR e.vendor_name LIKE ?)';
    params.push(term, term, term);
  }

  const result = db.prepare(query).get(...params) as { count: number };
  return result.count;
}

function getById(db: Database.Database, id: number) {
  return db.prepare(`
    SELECT e.id, e.expense_no, e.expense_category, e.description, e.amount,
           e.expense_date, e.payment_method, e.reference_no, e.vendor_name,
           e.project, e.status, e.created_at, e.updated_at, u.full_name as created_by_name
    FROM expenses e LEFT JOIN users u ON e.created_by = u.id WHERE e.id = ?
  `).get(id);
}

function postEditedExpense(input: {
  db: Database.Database;
  id: number;
  expenseNo: string;
  wasGlWorthy: boolean;
  willBeGlWorthy: boolean;
  moneyChanged: boolean;
  existingExpenseDate: string;
  existingPaymentMethod: string;
  newAmount: number;
  newDate: string;
  newMethod: string;
  userId?: number;
}): void {
  const {
    db, id, expenseNo, wasGlWorthy, willBeGlWorthy, moneyChanged,
    existingExpenseDate, existingPaymentMethod, newAmount, newDate, newMethod, userId,
  } = input;
  if (!willBeGlWorthy || !((!wasGlWorthy && willBeGlWorthy) || (wasGlWorthy && moneyChanged))) return;

  const cashCode = newMethod === 'Credit' ? '2115' : AccountingService._cashOrBankAccountCode(newMethod || 'cash');
  const fundsAccount = AccountingService.getAccountByCode(db, cashCode);
  if (!fundsAccount) {
    throw new Error(`Chart of accounts is missing required account: ${cashCode}`);
  }
  AccountingService.postExpenseEntry(db, {
    expenseId: id,
    expenseNo,
    amount: newAmount,
    expenseDate: newDate,
    paymentMethod: newMethod || undefined,
    userId,
  });
  // ACCT-013: chronological suffix check. Moving an outflow earlier can
  // overdraw a day between the new and old dates even when the balance
  // at the new date and today both look fine. Credit expenses do not
  // touch cash (assertSufficientFunds here only guarded the new date;
  // the timeline strictly subsumes it).
  if (existingPaymentMethod !== 'Credit') {
    assertCashTimeline(db, {
      paymentMethod: existingPaymentMethod || undefined,
      fromDate: existingExpenseDate,
    });
  }
  if (newMethod !== 'Credit') {
    assertCashTimeline(db, { paymentMethod: newMethod, fromDate: newDate });
  }
}

function update(db: Database.Database, id: number, data: UpdateExpenseDTO, opts?: { userId?: number }): void {
  const existing = getById(db, id) as Record<string, unknown> | undefined;
  if (!existing) throw new Error('Expense not found');

  AccountingService.assertPeriodNotClosed(db, String(existing.expense_date), `Expense ${existing.expense_no}`);

  const glWorthy = (status: unknown): boolean =>
    !(GL_INACTIVE_EXPENSE_STATUSES as readonly string[]).includes(String(status));
  const wasGlWorthy = glWorthy(existing.status);

  const newStatus = data.status !== undefined ? data.status : String(existing.status);
  const newCategory = data.expense_category || existing.expense_category;
  const newDescription = data.description ?? existing.description;
  const newAmount = data.amount !== undefined ? data.amount : Number(existing.amount);
  const newDate = String(data.expense_date || existing.expense_date);
  const newMethod = String(data.payment_method || existing.payment_method || '');
  const newReference = data.reference_no ?? existing.reference_no;
  const newVendor = data.vendor_name ?? existing.vendor_name;
  const newProject = data.project ?? existing.project;
  const willBeGlWorthy = glWorthy(newStatus);

  const moneyChanged =
    newAmount !== Number(existing.amount) ||
    String(newDate) !== String(existing.expense_date) ||
    newMethod !== String(existing.payment_method ?? '');

  db.transaction(() => {
    if (wasGlWorthy && (!willBeGlWorthy || moneyChanged) && existing.payment_method === 'Credit') {
      const paid = db.prepare('SELECT COALESCE(SUM(amount), 0) AS amount FROM expense_payments WHERE expense_id = ? AND voided_at IS NULL').get(id) as { amount: number };
      if (paid.amount > 0) throw new BusinessRuleError(409, 'Reverse expense payments before cancelling or changing the expense');
    }
    // GL lifecycle: Draft/Cancelled have no financial effect; every other
    // status (Recorded) is GL-worthiness. Void active EXPENSE lines whenever
    // the row leaves (or never reaches) GL-worthiness, and (re)post on
    // status transitions and money-field edits. The void-then-repost also
    // cleans up lines legacy Draft rows may already carry.
    if (!willBeGlWorthy) {
      AccountingService.voidJournalLinesByReference(db, 'EXPENSE', id, {
        voidedBy: opts?.userId ?? null,
        voidReason: `Expense ${existing.expense_no} moved to ${newStatus}`,
      });
    } else {
      const needsPosting =
        (!wasGlWorthy && willBeGlWorthy) || // Draft → Recorded
        (wasGlWorthy && willBeGlWorthy && moneyChanged); // edit while GL-worthy
      if (needsPosting) {
        AccountingService.voidJournalLinesByReference(db, 'EXPENSE', id, {
          voidedBy: opts?.userId ?? null,
          voidReason: 'Re-posted after edit',
        });
      }
    }

    db.prepare(`
      UPDATE expenses SET
        expense_category = ?, description = ?, amount = ?, expense_date = ?,
        payment_method = ?, reference_no = ?, vendor_name = ?, project = ?,
        status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?
    `).run(
      newCategory, newDescription, newAmount, newDate,
      newMethod, newReference, newVendor, newProject,
      newStatus, id
    );

    postEditedExpense({
      db,
      id,
      expenseNo: String(existing.expense_no),
      wasGlWorthy,
      willBeGlWorthy,
      moneyChanged,
      existingExpenseDate: String(existing.expense_date),
      existingPaymentMethod: String(existing.payment_method ?? ''),
      newAmount,
      newDate,
      newMethod,
      userId: opts?.userId,
    });
  })();
}

function getByDateRange(db: Database.Database, from_date: string, to_date: string) {
  const expenses = db.prepare(`
    SELECT e.id, e.expense_no, e.expense_category, e.description, e.amount,
           e.expense_date, e.payment_method, e.reference_no, e.vendor_name,
           e.project, e.status, e.created_at, u.full_name as created_by_name
    FROM expenses e LEFT JOIN users u ON e.created_by = u.id
    WHERE e.expense_date BETWEEN ? AND ? ORDER BY e.expense_date DESC
  `).all(from_date, to_date);

  const total = db.prepare(`SELECT SUM(amount) as total FROM expenses WHERE ${ACTIVE_EXPENSE_STATUS()} AND expense_date BETWEEN ? AND ?`).get(from_date, to_date) as { total: number } | undefined;

  return { expenses, total_amount: parseFloat(total?.total?.toString() || '0') };
}

function getByCategory(db: Database.Database, category: string, from_date?: string, to_date?: string) {
  let query = `
    SELECT e.id, e.expense_no, e.expense_category, e.description, e.amount,
           e.expense_date, e.payment_method, e.reference_no, e.vendor_name,
           e.project, e.status, e.created_at, u.full_name as created_by_name
    FROM expenses e LEFT JOIN users u ON e.created_by = u.id WHERE e.expense_category = ?
  `;
  const params: (string | number)[] = [category];

  if (from_date && to_date) { query += ' AND e.expense_date BETWEEN ? AND ?'; params.push(from_date, to_date); }
  query += ' ORDER BY e.expense_date DESC';

  const expenses = db.prepare(query).all(...params);

  let totalQuery = `SELECT SUM(amount) as total FROM expenses WHERE ${ACTIVE_EXPENSE_STATUS()} AND expense_category = ?`;
  const totalParams: (string | number)[] = [category];
  if (from_date && to_date) { totalQuery += ' AND expense_date BETWEEN ? AND ?'; totalParams.push(from_date, to_date); }

  const total = db.prepare(totalQuery).get(...totalParams) as { total: number } | undefined;

  return { expenses, total_amount: parseFloat(total?.total?.toString() || '0') };
}

function getSummary(db: Database.Database, from_date?: string, to_date?: string) {
  // H5: financial summaries count only GL-worthy expenses (Draft has no
  // cash effect yet, Cancelled has its GL lines voided) — same definition
  // as the P&L, cash flows and the journal.
  let query = `SELECT expense_category, COUNT(*) as count, SUM(amount) as total_amount FROM expenses WHERE ${ACTIVE_EXPENSE_STATUS()}`;
  const params: (string | number)[] = [];

  if (from_date && to_date) { query += ' AND expense_date BETWEEN ? AND ?'; params.push(from_date, to_date); }
  query += ' GROUP BY expense_category ORDER BY total_amount DESC';

  const categorySummary = db.prepare(query).all(...params);

  let overallQuery = `SELECT COUNT(*) as total_expenses, SUM(amount) as total_amount FROM expenses WHERE ${ACTIVE_EXPENSE_STATUS()}`;
  const overallParams: (string | number)[] = [];
  if (from_date && to_date) { overallQuery += ' AND expense_date BETWEEN ? AND ?'; overallParams.push(from_date, to_date); }

  const overall = db.prepare(overallQuery).get(...overallParams) as { total_expenses: number; total_amount: number };

  return { category_summary: categorySummary, overall_summary: overall };
}

function getAllCategories(db: Database.Database) {
  return db.prepare('SELECT id, category_name, description, is_active, created_at, updated_at FROM expense_categories ORDER BY category_name').all();
}

function getCategoryById(db: Database.Database, id: number) {
  return db.prepare('SELECT * FROM expense_categories WHERE id = ?').get(id);
}

function createCategory(db: Database.Database, data: ExpenseCategoryDTO): number {
  const existing = db.prepare('SELECT id FROM expense_categories WHERE category_name = ?').get(data.category_name);
  if (existing) throw new Error('Expense category already exists');

  const result = db.prepare('INSERT INTO expense_categories (category_name, description) VALUES (?, ?)').run(data.category_name, data.description || '');
  return result.lastInsertRowid as number;
}

function updateCategory(db: Database.Database, id: number, data: ExpenseCategoryDTO): void {
  const existing = getCategoryById(db, id) as Record<string, unknown> | undefined;
  if (!existing) throw new Error('Expense category not found');

  if (data.category_name && data.category_name !== existing.category_name) {
    const duplicate = db.prepare('SELECT id FROM expense_categories WHERE category_name = ? AND id != ?').get(data.category_name, id);
    if (duplicate) throw new Error('Expense category name already exists');
  }

  db.prepare(`
    UPDATE expense_categories SET
      category_name = COALESCE(?, category_name), description = COALESCE(?, description),
      is_active = COALESCE(?, is_active), updated_at = CURRENT_TIMESTAMP WHERE id = ?
  `).run(data.category_name, data.description, data.is_active, id);
}

function deleteCategory(db: Database.Database, id: number): void {
  const existing = getCategoryById(db, id) as { category_name: string } | undefined;
  if (!existing) throw new Error('Expense category not found');

  const count = db.prepare('SELECT COUNT(*) as count FROM expenses WHERE expense_category = ?').get(existing.category_name) as { count: number };
  if (count.count > 0) throw new Error('Cannot delete expense category. It is being used by existing expenses.');

  db.prepare('DELETE FROM expense_categories WHERE id = ?').run(id);
}

function getStatusOptions() {
  // TASK 25 Option A: Draft → Recorded → Cancelled (GL posts on leave-Draft).
  return [
    { value: 'Draft', label: 'Draft' },
    { value: 'Recorded', label: 'Recorded' },
    { value: 'Cancelled', label: 'Cancelled' },
  ];
}

function getPaymentMethodOptions(context: 'cash' | 'expense' = 'cash') {
  return [
    ...(context === 'expense' ? [{ value: 'Credit', label: 'Credit' }] : []),
    { value: 'Cash', label: 'Cash' },
    { value: 'Check', label: 'Check' },
    { value: 'Bank Transfer', label: 'Bank Transfer' },
    { value: 'Easypaisa', label: 'Easypaisa' },
    { value: 'JazzCash', label: 'JazzCash' },
    { value: 'UPaisa', label: 'UPaisa' },
    { value: 'Credit Card', label: 'Credit Card' },
    { value: 'Debit Card', label: 'Debit Card' },
    { value: 'Online Transfer', label: 'Online Transfer' },
  ];
}

export default {
  generateExpenseNo,
  create,
  getAll,
  getCount,
  getById,
  update,
  getByDateRange,
  getByCategory,
  getSummary,
  getAllCategories,
  getCategoryById,
  createCategory,
  updateCategory,
  deleteCategory,
  getStatusOptions,
  getPaymentMethodOptions,
};
