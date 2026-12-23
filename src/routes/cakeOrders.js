import express from 'express';
import { v4 as uuidv4 } from 'uuid';
import { getDb, withTransaction } from '../db/database.js';
import { authenticate, requirePermission, resolveBranchId } from '../middleware/auth.js';
import { logActivity, nextDocumentNumber, getSetting, createNotification } from '../utils/helpers.js';

const router = express.Router();
router.use(authenticate);

const VALID_STATUSES = ['Pending', 'Confirmed', 'Preparing', 'Ready', 'Out for Delivery', 'Delivered', 'Cancelled'];

router.get('/', requirePermission('cake_orders.view'), (req, res) => {
  const db = getDb();
  const branchId = resolveBranchId(req, { allowAll: true });
  const { status, upcoming_only } = req.query;

  let sql = `
    SELECT co.*, b.name AS branch_name, u.name AS baker_name
    FROM cake_orders co
    JOIN branches b ON b.id = co.branch_id
    LEFT JOIN users u ON u.id = co.assigned_baker_id
    WHERE 1=1
  `;
  const params = [];

  if (branchId && branchId !== 'all') {
    sql += ' AND co.branch_id = ?';
    params.push(branchId);
  }
  if (status) {
    sql += ' AND co.order_status = ?';
    params.push(status);
  }
  if (upcoming_only === 'true') {
    sql += ` AND co.order_status NOT IN ('Delivered', 'Cancelled') AND datetime(co.booking_datetime) >= datetime('now', '-1 day')`;
  }

  sql += ' ORDER BY co.booking_datetime ASC';
  res.json({ orders: db.prepare(sql).all(...params) });
});

router.post('/', requirePermission('cake_orders.manage'), (req, res) => {
  const branchId = resolveBranchId(req);
  if (!branchId) return res.status(400).json({ error: 'Branch is required' });

  const {
    customer_id = null, customer_name, customer_phone, flavour, weight = 1, weight_unit = 'kg',
    is_eggless = true, design_notes = '', reference_photo_url = null, cake_message = '',
    special_instructions = '', delivery_type = 'pickup', delivery_address = '',
    booking_datetime, assigned_baker_id = null, total_price = 0, advance_paid = 0,
  } = req.body || {};

  if (!customer_name || !customer_phone || !flavour || !booking_datetime) {
    return res.status(400).json({ error: 'customer_name, customer_phone, flavour, and booking_datetime are required' });
  }

  const numbering = getSetting('invoice_numbering', { cake_order_prefix: 'CKO' });
  const orderNumber = nextDocumentNumber(numbering.cake_order_prefix || 'CKO', 'cake_orders', 'order_number');
  const orderId = uuidv4();

  const total = Number(total_price || 0);
  const advance = Number(advance_paid || 0);
  const remaining = Math.max(0, Number((total - advance).toFixed(2)));
  const paymentStatus = advance >= total && total > 0 ? 'paid' : advance > 0 ? 'partial' : 'unpaid';

  withTransaction((db) => {
    let resolvedCustomerId = customer_id;
    if (!resolvedCustomerId) {
      const existingCust = db.prepare('SELECT id FROM customers WHERE phone = ?').get(customer_phone.trim());
      if (existingCust) {
        resolvedCustomerId = existingCust.id;
      } else {
        resolvedCustomerId = uuidv4();
        db.prepare('INSERT INTO customers (id, name, phone, address) VALUES (?, ?, ?, ?)').run(
          resolvedCustomerId, customer_name.trim(), customer_phone.trim(), delivery_address || null
        );
      }
    }

    db.prepare(`
      INSERT INTO cake_orders (
        id, order_number, branch_id, customer_id, customer_name, customer_phone,
        flavour, weight, weight_unit, is_eggless, design_notes, reference_photo_url,
        cake_message, special_instructions, delivery_type, delivery_address, booking_datetime,
        assigned_baker_id, total_price, advance_paid, remaining_balance, payment_status,
        order_status, created_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending', ?)
    `).run(
      orderId, orderNumber, branchId, resolvedCustomerId, customer_name.trim(), customer_phone.trim(),
      flavour, Number(weight), weight_unit, is_eggless ? 1 : 0, design_notes, reference_photo_url,
      cake_message, special_instructions, delivery_type, delivery_address, booking_datetime,
      assigned_baker_id, total, advance, remaining, paymentStatus, req.user.id
    );
  });

  createNotification({
    branchId,
    type: 'new_order',
    title: `New Custom Cake Order ${orderNumber}`,
    message: `${weight}${weight_unit} ${flavour} for ${customer_name} due ${booking_datetime}.`,
    severity: 'info',
    entityType: 'cake_order',
    entityId: orderId,
  });

  logActivity({ userId: req.user.id, branchId, action: 'CREATE_CAKE_ORDER', entityType: 'cake_order', entityId: orderId, details: { orderNumber } });
  const order = getDb().prepare('SELECT * FROM cake_orders WHERE id = ?').get(orderId);
  res.status(201).json({ order });
});

router.patch('/:id/status', requirePermission('cake_orders.manage'), (req, res) => {
  const { order_status, assigned_baker_id, advance_paid_add } = req.body || {};
  const db = getDb();
  const order = db.prepare('SELECT * FROM cake_orders WHERE id = ?').get(req.params.id);
  if (!order) return res.status(404).json({ error: 'Cake order not found' });

  if (order_status && !VALID_STATUSES.includes(order_status)) {
    return res.status(400).json({ error: `Invalid status. Must be one of: ${VALID_STATUSES.join(', ')}` });
  }

  let newAdvance = order.advance_paid;
  if (advance_paid_add && Number(advance_paid_add) > 0) {
    newAdvance = Number((order.advance_paid + Number(advance_paid_add)).toFixed(2));
  }
  const newBalance = Math.max(0, Number((order.total_price - newAdvance).toFixed(2)));
  const newPayStatus = newAdvance >= order.total_price && order.total_price > 0 ? 'paid' : newAdvance > 0 ? 'partial' : 'unpaid';

  db.prepare(`
    UPDATE cake_orders
    SET order_status = ?, assigned_baker_id = ?, advance_paid = ?, remaining_balance = ?, payment_status = ?, updated_at = datetime('now')
    WHERE id = ?
  `).run(
    order_status ?? order.order_status,
    assigned_baker_id !== undefined ? assigned_baker_id : order.assigned_baker_id,
    newAdvance,
    newBalance,
    newPayStatus,
    order.id
  );

  logActivity({ userId: req.user.id, branchId: order.branch_id, action: 'UPDATE_CAKE_ORDER', entityType: 'cake_order', entityId: order.id, details: { order_status } });
  res.json({ order: db.prepare('SELECT * FROM cake_orders WHERE id = ?').get(order.id) });
});

export default router;
