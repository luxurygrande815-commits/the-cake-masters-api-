import { v4 as uuidv4 } from 'uuid';
import { getDb } from '../db/database.js';

export function logActivity({ userId = null, branchId = null, action, entityType, entityId = null, details = null }) {
  try {
    const db = getDb();
    db.prepare(`
      INSERT INTO activity_logs (id, user_id, branch_id, action, entity_type, entity_id, details_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      uuidv4(),
      userId,
      branchId,
      action,
      entityType,
      entityId,
      details ? JSON.stringify(details) : null
    );
  } catch {
    // Do not break business operations if audit logging fails
  }
}

export function createNotification({ branchId = null, userId = null, type, title, message, severity = 'info', entityType = null, entityId = null }) {
  try {
    const db = getDb();
    db.prepare(`
      INSERT INTO notifications (id, branch_id, user_id, type, title, message, severity, entity_type, entity_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(uuidv4(), branchId, userId, type, title, message, severity, entityType, entityId);
  } catch {
    // ignore notification error
  }
}

export function nextDocumentNumber(prefix, table, column) {
  const db = getDb();
  const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const likePattern = `${prefix}-${datePart}-%`;
  const row = db.prepare(`SELECT COUNT(*) AS cnt FROM ${table} WHERE ${column} LIKE ?`).get(likePattern);
  const seq = String((row?.cnt || 0) + 1).padStart(4, '0');
  return `${prefix}-${datePart}-${seq}`;
}

export function getSetting(key, fallback = null) {
  const db = getDb();
  const row = db.prepare('SELECT value_json FROM settings WHERE key = ?').get(key);
  if (!row) return fallback;
  try {
    return JSON.parse(row.value_json);
  } catch {
    return fallback;
  }
}

export function checkAndNotifyLowStock(db, branchId, productId) {
  const bp = db.prepare(`
    SELECT bp.stock_quantity, bp.min_stock_level, p.name, p.unit, b.name AS branch_name
    FROM branch_products bp
    JOIN products p ON p.id = bp.product_id
    JOIN branches b ON b.id = bp.branch_id
    WHERE bp.branch_id = ? AND bp.product_id = ?
  `).get(branchId, productId);

  if (bp && bp.stock_quantity <= bp.min_stock_level) {
    const recent = db.prepare(`
      SELECT id FROM notifications
      WHERE branch_id = ? AND entity_id = ? AND type = 'low_stock' AND is_read = 0
      LIMIT 1
    `).get(branchId, productId);
    if (!recent) {
      createNotification({
        branchId,
        type: 'low_stock',
        title: `Low Stock: ${bp.name}`,
        message: `${bp.name} at ${bp.branch_name} is down to ${bp.stock_quantity} ${bp.unit} (min: ${bp.min_stock_level}).`,
        severity: bp.stock_quantity <= 0 ? 'critical' : 'warning',
        entityType: 'product',
        entityId: productId,
      });
    }
  }
}
