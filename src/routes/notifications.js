import express from 'express';
import { getDb } from '../db/database.js';
import { authenticate, resolveBranchId } from '../middleware/auth.js';
import { createNotification } from '../utils/helpers.js';

const router = express.Router();
router.use(authenticate);

router.get('/', (req, res) => {
  const db = getDb();
  const branchId = resolveBranchId(req, { allowAll: true });

  // Auto-generate alerts for expiring batches (within 3 days) and upcoming cake orders (next 24h)
  const expiringBatches = db.prepare(`
    SELECT ib.id, ib.branch_id, ib.batch_number, ib.expiry_date, p.name AS product_name
    FROM inventory_batches ib
    JOIN products p ON p.id = ib.product_id
    WHERE ib.quantity > 0 AND ib.expiry_date IS NOT NULL
      AND date(ib.expiry_date) <= date('now', '+3 days')
  `).all();

  for (const b of expiringBatches) {
    const exists = db.prepare(`SELECT id FROM notifications WHERE entity_id = ? AND type = 'expiring_product' AND is_read = 0`).get(b.id);
    if (!exists) {
      createNotification({
        branchId: b.branch_id,
        type: 'expiring_product',
        title: `Expiring Soon: ${b.product_name}`,
        message: `Batch ${b.batch_number} expires on ${b.expiry_date}.`,
        severity: 'warning',
        entityType: 'batch',
        entityId: b.id,
      });
    }
  }

  const upcomingOrders = db.prepare(`
    SELECT id, branch_id, order_number, customer_name, flavour, booking_datetime
    FROM cake_orders
    WHERE order_status NOT IN ('Delivered', 'Cancelled')
      AND datetime(booking_datetime) BETWEEN datetime('now') AND datetime('now', '+24 hours')
  `).all();

  for (const o of upcomingOrders) {
    const exists = db.prepare(`SELECT id FROM notifications WHERE entity_id = ? AND type = 'upcoming_cake_order' AND is_read = 0`).get(o.id);
    if (!exists) {
      createNotification({
        branchId: o.branch_id,
        type: 'upcoming_cake_order',
        title: `Upcoming Cake Order: ${o.order_number}`,
        message: `${o.flavour} for ${o.customer_name} due at ${o.booking_datetime}.`,
        severity: 'info',
        entityType: 'cake_order',
        entityId: o.id,
      });
    }
  }

  let sql = `
    SELECT n.*, b.name AS branch_name
    FROM notifications n
    LEFT JOIN branches b ON b.id = n.branch_id
    WHERE 1=1
  `;
  const params = [];
  if (branchId && branchId !== 'all') {
    sql += ' AND (n.branch_id = ? OR n.branch_id IS NULL)';
    params.push(branchId);
  }
  sql += ' ORDER BY n.is_read ASC, n.created_at DESC LIMIT 80';

  const notifications = db.prepare(sql).all(...params);
  const unreadCount = notifications.filter(n => !n.is_read).length;
  res.json({ notifications, unreadCount });
});

router.patch('/:id/read', (req, res) => {
  getDb().prepare('UPDATE notifications SET is_read = 1 WHERE id = ?').run(req.params.id);
  res.json({ success: true });
});

router.post('/mark-all-read', (req, res) => {
  const branchId = resolveBranchId(req, { allowAll: true });
  if (branchId && branchId !== 'all') {
    getDb().prepare('UPDATE notifications SET is_read = 1 WHERE branch_id = ?').run(branchId);
  } else {
    getDb().prepare('UPDATE notifications SET is_read = 1').run();
  }
  res.json({ success: true });
});

export default router;
