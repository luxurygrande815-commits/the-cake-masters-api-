import express from 'express';
import { v4 as uuidv4 } from 'uuid';
import { getDb } from '../db/database.js';
import { authenticate, requirePermission } from '../middleware/auth.js';

const router = express.Router();
router.use(authenticate);

router.get('/', requirePermission('customers.view'), (req, res) => {
  const db = getDb();
  const { search } = req.query;
  let sql = 'SELECT * FROM customers WHERE 1=1';
  const params = [];
  if (search) {
    sql += ' AND (LOWER(name) LIKE LOWER(?) OR phone LIKE ? OR LOWER(email) LIKE LOWER(?))';
    const q = `%${search}%`;
    params.push(q, q, q);
  }
  sql += ' ORDER BY total_spending DESC, created_at DESC';
  res.json({ customers: db.prepare(sql).all(...params) });
});

router.get('/:id', requirePermission('customers.view'), (req, res) => {
  const db = getDb();
  const customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(req.params.id);
  if (!customer) return res.status(404).json({ error: 'Customer not found' });

  const invoices = db.prepare(`
    SELECT i.*, b.name AS branch_name
    FROM invoices i
    JOIN branches b ON b.id = i.branch_id
    WHERE i.customer_id = ?
    ORDER BY i.created_at DESC
  `).all(customer.id);

  const cakeOrders = db.prepare(`
    SELECT co.*, b.name AS branch_name
    FROM cake_orders co
    JOIN branches b ON b.id = co.branch_id
    WHERE co.customer_id = ?
    ORDER BY co.booking_datetime DESC
  `).all(customer.id);

  res.json({ customer, invoices, cakeOrders });
});

router.post('/', requirePermission('customers.manage'), (req, res) => {
  const { name, phone, email = null, address = null, notes = '' } = req.body || {};
  if (!name || !phone) return res.status(400).json({ error: 'name and phone are required' });

  const db = getDb();
  const existing = db.prepare('SELECT id FROM customers WHERE phone = ?').get(phone.trim());
  if (existing) return res.status(409).json({ error: 'Customer with this phone already exists' });

  const id = uuidv4();
  db.prepare(`
    INSERT INTO customers (id, name, phone, email, address, notes)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, name.trim(), phone.trim(), email, address, notes);

  res.status(201).json({ customer: db.prepare('SELECT * FROM customers WHERE id = ?').get(id) });
});

router.put('/:id', requirePermission('customers.manage'), (req, res) => {
  const { name, phone, email, address, notes, loyalty_points } = req.body || {};
  const db = getDb();
  const existing = db.prepare('SELECT * FROM customers WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Customer not found' });

  db.prepare(`
    UPDATE customers
    SET name = ?, phone = ?, email = ?, address = ?, notes = ?, loyalty_points = ?, updated_at = datetime('now')
    WHERE id = ?
  `).run(
    name ?? existing.name,
    phone ?? existing.phone,
    email !== undefined ? email : existing.email,
    address !== undefined ? address : existing.address,
    notes !== undefined ? notes : existing.notes,
    loyalty_points !== undefined ? Number(loyalty_points) : existing.loyalty_points,
    existing.id
  );
  res.json({ customer: db.prepare('SELECT * FROM customers WHERE id = ?').get(existing.id) });
});

export default router;
