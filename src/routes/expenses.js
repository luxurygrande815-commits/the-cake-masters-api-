import express from 'express';
import { v4 as uuidv4 } from 'uuid';
import { getDb } from '../db/database.js';
import { authenticate, requirePermission, resolveBranchId } from '../middleware/auth.js';
import { logActivity } from '../utils/helpers.js';

const router = express.Router();
router.use(authenticate);

router.get('/', requirePermission('expenses.view'), (req, res) => {
  const db = getDb();
  const branchId = resolveBranchId(req, { allowAll: true });
  const { from_date, to_date, category } = req.query;

  let sql = `
    SELECT e.*, b.name AS branch_name, u.name AS recorded_by_name
    FROM expenses e
    JOIN branches b ON b.id = e.branch_id
    LEFT JOIN users u ON u.id = e.recorded_by
    WHERE 1=1
  `;
  const params = [];

  if (branchId && branchId !== 'all') {
    sql += ' AND e.branch_id = ?';
    params.push(branchId);
  }
  if (category) {
    sql += ' AND e.category = ?';
    params.push(category);
  }
  if (from_date && to_date) {
    sql += ' AND date(e.expense_date) BETWEEN date(?) AND date(?)';
    params.push(from_date, to_date);
  }

  sql += ' ORDER BY e.expense_date DESC, e.created_at DESC';
  res.json({ expenses: db.prepare(sql).all(...params) });
});

router.post('/', requirePermission('expenses.manage'), (req, res) => {
  const branchId = resolveBranchId(req);
  if (!branchId) return res.status(400).json({ error: 'Branch is required' });

  const { category, amount, description = '', expense_date, payment_method = 'cash', reference_no = '' } = req.body || {};
  if (!category || !amount || Number(amount) <= 0) {
    return res.status(400).json({ error: 'category and positive amount are required' });
  }

  const id = uuidv4();
  const dateStr = expense_date || new Date().toISOString().slice(0, 10);
  getDb().prepare(`
    INSERT INTO expenses (id, branch_id, category, amount, description, expense_date, payment_method, reference_no, recorded_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, branchId, category, Number(amount), description, dateStr, payment_method, reference_no, req.user.id);

  logActivity({ userId: req.user.id, branchId, action: 'CREATE_EXPENSE', entityType: 'expense', entityId: id, details: { category, amount } });
  res.status(201).json({ expense: getDb().prepare('SELECT * FROM expenses WHERE id = ?').get(id) });
});

router.delete('/:id', requirePermission('expenses.manage'), (req, res) => {
  const db = getDb();
  const exp = db.prepare('SELECT * FROM expenses WHERE id = ?').get(req.params.id);
  if (!exp) return res.status(404).json({ error: 'Expense not found' });
  db.prepare('DELETE FROM expenses WHERE id = ?').run(exp.id);
  logActivity({ userId: req.user.id, branchId: exp.branch_id, action: 'DELETE_EXPENSE', entityType: 'expense', entityId: exp.id });
  res.json({ success: true });
});

export default router;
