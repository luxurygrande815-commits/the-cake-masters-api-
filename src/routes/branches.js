import express from 'express';
import { v4 as uuidv4 } from 'uuid';
import { getDb, withTransaction } from '../db/database.js';
import { authenticate, requireSuperAdmin, requirePermission, resolveBranchId } from '../middleware/auth.js';
import { logActivity, createNotification } from '../utils/helpers.js';

const router = express.Router();
router.use(authenticate);

router.get('/', (req, res) => {
  const db = getDb();
  if (req.user.role_name === 'super_admin') {
    const branches = db.prepare(`
      SELECT b.*, u.name AS manager_name,
             (SELECT COUNT(*) FROM users us WHERE us.assigned_branch_id = b.id AND us.is_active = 1) AS staff_count
      FROM branches b
      LEFT JOIN users u ON u.id = b.manager_id
      ORDER BY b.created_at ASC
    `).all();
    return res.json({ branches });
  }

  const branches = db.prepare(`
    SELECT b.*, u.name AS manager_name
    FROM branches b
    LEFT JOIN users u ON u.id = b.manager_id
    WHERE b.id = ?
  `).all(req.user.assigned_branch_id);
  res.json({ branches });
});

router.post('/', requireSuperAdmin, (req, res) => {
  const { code, name, address, city, state, state_code, phone, email, gstin, manager_id } = req.body || {};
  if (!code || !name || !address || !city || !state || !phone) {
    return res.status(400).json({ error: 'code, name, address, city, state, and phone are required' });
  }

  const id = uuidv4();
  withTransaction((db) => {
    db.prepare(`
      INSERT INTO branches (id, code, name, address, city, state, state_code, phone, email, gstin, manager_id, is_active)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
    `).run(id, code.trim().toUpperCase(), name.trim(), address.trim(), city.trim(), state.trim(), state_code || '27', phone.trim(), email || null, gstin || null, manager_id || null);

    // Initialize branch_products entries for all existing products
    const products = db.prepare('SELECT id FROM products').all();
    const insertBP = db.prepare(`
      INSERT OR IGNORE INTO branch_products (id, branch_id, product_id, is_available, stock_quantity, min_stock_level)
      VALUES (?, ?, ?, 1, 0, 5)
    `);
    for (const p of products) {
      insertBP.run(uuidv4(), id, p.id);
    }
  });

  logActivity({ userId: req.user.id, branchId: id, action: 'CREATE_BRANCH', entityType: 'branch', entityId: id, details: { name, code } });
  const branch = getDb().prepare('SELECT * FROM branches WHERE id = ?').get(id);
  res.status(201).json({ branch });
});

router.put('/:id', requireSuperAdmin, (req, res) => {
  const { id } = req.params;
  const { code, name, address, city, state, state_code, phone, email, gstin, manager_id, is_active } = req.body || {};
  const db = getDb();
  const existing = db.prepare('SELECT * FROM branches WHERE id = ?').get(id);
  if (!existing) return res.status(404).json({ error: 'Branch not found' });

  db.prepare(`
    UPDATE branches
    SET code = ?, name = ?, address = ?, city = ?, state = ?, state_code = ?,
        phone = ?, email = ?, gstin = ?, manager_id = ?, is_active = ?, updated_at = datetime('now')
    WHERE id = ?
  `).run(
    code ?? existing.code,
    name ?? existing.name,
    address ?? existing.address,
    city ?? existing.city,
    state ?? existing.state,
    state_code ?? existing.state_code,
    phone ?? existing.phone,
    email ?? existing.email,
    gstin ?? existing.gstin,
    manager_id !== undefined ? manager_id : existing.manager_id,
    is_active !== undefined ? (is_active ? 1 : 0) : existing.is_active,
    id
  );

  logActivity({ userId: req.user.id, branchId: id, action: 'UPDATE_BRANCH', entityType: 'branch', entityId: id });
  res.json({ branch: db.prepare('SELECT * FROM branches WHERE id = ?').get(id) });
});

router.get('/comparison', requireSuperAdmin, (req, res) => {
  const db = getDb();
  const { from_date, to_date } = req.query;
  const dateFilterInv = from_date && to_date ? `AND date(i.created_at) BETWEEN date(?) AND date(?)` : '';
  const dateFilterExp = from_date && to_date ? `AND date(e.expense_date) BETWEEN date(?) AND date(?)` : '';
  const params = from_date && to_date ? [from_date, to_date] : [];

  const rows = db.prepare(`
    SELECT b.id, b.code, b.name, b.city, b.is_active,
      COALESCE((SELECT SUM(i.total_amount) FROM invoices i WHERE i.branch_id = b.id AND i.status = 'completed' ${dateFilterInv}), 0) AS total_sales,
      COALESCE((SELECT COUNT(*) FROM invoices i WHERE i.branch_id = b.id AND i.status = 'completed' ${dateFilterInv}), 0) AS invoice_count,
      COALESCE((SELECT SUM(e.amount) FROM expenses e WHERE e.branch_id = b.id ${dateFilterExp}), 0) AS total_expenses,
      COALESCE((SELECT COUNT(*) FROM cake_orders co WHERE co.branch_id = b.id AND co.order_status NOT IN ('Delivered', 'Cancelled')), 0) AS active_cake_orders,
      COALESCE((SELECT COUNT(*) FROM branch_products bp WHERE bp.branch_id = b.id AND bp.stock_quantity <= bp.min_stock_level), 0) AS low_stock_count
    FROM branches b
    ORDER BY total_sales DESC
  `).all(...params, ...params, ...params);

  res.json({ comparison: rows });
});

router.get('/daily-closings', requirePermission('closing.manage'), (req, res) => {
  const db = getDb();
  const branchId = resolveBranchId(req, { allowAll: true });
  let sql = `
    SELECT dc.*, b.name AS branch_name, u.name AS closed_by_name
    FROM daily_closings dc
    JOIN branches b ON b.id = dc.branch_id
    LEFT JOIN users u ON u.id = dc.closed_by
  `;
  const params = [];
  if (branchId && branchId !== 'all') {
    sql += ' WHERE dc.branch_id = ?';
    params.push(branchId);
  }
  sql += ' ORDER BY dc.closing_date DESC LIMIT 60';
  res.json({ closings: db.prepare(sql).all(...params) });
});

router.post('/daily-closings', requirePermission('closing.manage'), (req, res) => {
  const branchId = resolveBranchId(req);
  if (!branchId) return res.status(400).json({ error: 'Branch is required' });

  const { closing_date, opening_cash = 0, actual_cash_counted = 0, notes = '' } = req.body || {};
  const targetDate = closing_date || new Date().toISOString().slice(0, 10);
  const db = getDb();

  const existing = db.prepare('SELECT id FROM daily_closings WHERE branch_id = ? AND closing_date = ?').get(branchId, targetDate);
  if (existing) {
    return res.status(409).json({ error: `Daily closing already recorded for ${targetDate}` });
  }

  const salesByMethod = db.prepare(`
    SELECT ip.payment_method, COALESCE(SUM(ip.amount), 0) AS total
    FROM invoice_payments ip
    JOIN invoices i ON i.id = ip.invoice_id
    WHERE i.branch_id = ? AND i.status = 'completed' AND date(ip.created_at) = date(?)
    GROUP BY ip.payment_method
  `).all(branchId, targetDate);

  const methodMap = Object.fromEntries(salesByMethod.map(r => [r.payment_method, r.total]));
  const cash_sales = methodMap.cash || 0;
  const upi_sales = methodMap.upi || 0;
  const card_sales = methodMap.card || 0;
  const online_sales = (methodMap.online || 0) + (methodMap.advance || 0);
  const total_sales = cash_sales + upi_sales + card_sales + online_sales;

  const expRow = db.prepare(`
    SELECT COALESCE(SUM(amount), 0) AS total
    FROM expenses
    WHERE branch_id = ? AND date(expense_date) = date(?)
  `).get(branchId, targetDate);
  const total_expenses = expRow?.total || 0;

  const expectedCash = Number(opening_cash) + cash_sales;
  const cash_variance = Number(actual_cash_counted) - expectedCash;

  const id = uuidv4();
  db.prepare(`
    INSERT INTO daily_closings (
      id, branch_id, closing_date, opening_cash, cash_sales, upi_sales, card_sales,
      online_sales, total_sales, total_expenses, actual_cash_counted, cash_variance, notes, closed_by
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, branchId, targetDate, Number(opening_cash), cash_sales, upi_sales, card_sales,
    online_sales, total_sales, total_expenses, Number(actual_cash_counted), cash_variance, notes, req.user.id
  );

  createNotification({
    branchId,
    type: 'branch_closing',
    title: `Daily Closing Completed (${targetDate})`,
    message: `Sales: ₹${total_sales.toFixed(2)}, Expenses: ₹${total_expenses.toFixed(2)}, Cash Variance: ₹${cash_variance.toFixed(2)}`,
    severity: Math.abs(cash_variance) > 100 ? 'warning' : 'info',
    entityType: 'daily_closing',
    entityId: id,
  });

  logActivity({ userId: req.user.id, branchId, action: 'DAILY_CLOSING', entityType: 'daily_closing', entityId: id });
  res.status(201).json({ closing: db.prepare('SELECT * FROM daily_closings WHERE id = ?').get(id) });
});

export default router;
