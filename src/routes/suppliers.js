import express from 'express';
import { v4 as uuidv4 } from 'uuid';
import { getDb, withTransaction } from '../db/database.js';
import { authenticate, requirePermission, resolveBranchId } from '../middleware/auth.js';
import { nextDocumentNumber, getSetting, logActivity } from '../utils/helpers.js';

const router = express.Router();
router.use(authenticate);

router.get('/', requirePermission('suppliers.view'), (req, res) => {
  const db = getDb();
  res.json({ suppliers: db.prepare('SELECT * FROM suppliers WHERE is_active = 1 ORDER BY name').all() });
});

router.post('/', requirePermission('suppliers.manage'), (req, res) => {
  const { name, contact_person = '', phone, email = '', address = '', gstin = '', products_supplied = '' } = req.body || {};
  if (!name || !phone) return res.status(400).json({ error: 'name and phone are required' });

  const id = uuidv4();
  getDb().prepare(`
    INSERT INTO suppliers (id, name, contact_person, phone, email, address, gstin, products_supplied)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, name.trim(), contact_person, phone.trim(), email, address, gstin, products_supplied);

  res.status(201).json({ supplier: getDb().prepare('SELECT * FROM suppliers WHERE id = ?').get(id) });
});

router.get('/purchases', requirePermission('suppliers.view'), (req, res) => {
  const db = getDb();
  const branchId = resolveBranchId(req, { allowAll: true });
  let sql = `
    SELECT po.*, s.name AS supplier_name, b.name AS branch_name
    FROM purchase_orders po
    JOIN suppliers s ON s.id = po.supplier_id
    JOIN branches b ON b.id = po.branch_id
  `;
  const params = [];
  if (branchId && branchId !== 'all') {
    sql += ' WHERE po.branch_id = ?';
    params.push(branchId);
  }
  sql += ' ORDER BY po.created_at DESC';
  const purchases = db.prepare(sql).all(...params);
  const itemStmt = db.prepare('SELECT * FROM purchase_order_items WHERE purchase_order_id = ?');
  res.json({ purchases: purchases.map(p => ({ ...p, items: itemStmt.all(p.id) })) });
});

router.post('/purchases', requirePermission('suppliers.manage'), (req, res) => {
  const branchId = resolveBranchId(req);
  if (!branchId) return res.status(400).json({ error: 'Branch is required' });

  const { supplier_id, invoice_number = '', paid_amount = 0, payment_method = 'bank', notes = '', items = [] } = req.body || {};
  if (!supplier_id || items.length === 0) {
    return res.status(400).json({ error: 'supplier_id and items are required' });
  }

  const numbering = getSetting('invoice_numbering', { po_prefix: 'PO' });
  const poNumber = nextDocumentNumber(numbering.po_prefix || 'PO', 'purchase_orders', 'po_number');
  const poId = uuidv4();

  withTransaction((db) => {
    let subtotal = 0;
    let taxAmount = 0;
    for (const item of items) {
      const lineSub = Number(item.quantity) * Number(item.unit_cost);
      const lineTax = (lineSub * Number(item.gst_rate || 0)) / 100;
      subtotal += lineSub;
      taxAmount += lineTax;
    }
    const totalAmount = Number((subtotal + taxAmount).toFixed(2));
    const paid = Number(paid_amount || 0);
    const payStatus = paid >= totalAmount ? 'paid' : paid > 0 ? 'partial' : 'unpaid';

    db.prepare(`
      INSERT INTO purchase_orders (
        id, po_number, branch_id, supplier_id, invoice_number, subtotal, tax_amount,
        total_amount, paid_amount, payment_status, status, notes, created_by, received_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?, datetime('now'))
    `).run(poId, poNumber, branchId, supplier_id, invoice_number, subtotal, taxAmount, totalAmount, paid, payStatus, notes, req.user.id);

    const insItem = db.prepare(`
      INSERT INTO purchase_order_items (id, purchase_order_id, product_id, item_name, quantity, unit, unit_cost, gst_rate, total_cost, batch_number, expiry_date)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (const item of items) {
      const qty = Number(item.quantity);
      const unitCost = Number(item.unit_cost);
      const totalCost = Number((qty * unitCost * (1 + Number(item.gst_rate || 0) / 100)).toFixed(2));
      insItem.run(
        uuidv4(), poId, item.product_id || null, item.item_name || 'Ingredient/Supply',
        qty, item.unit || 'kg', unitCost, Number(item.gst_rate || 0), totalCost,
        item.batch_number || null, item.expiry_date || null
      );

      if (item.product_id) {
        db.prepare(`
          INSERT INTO branch_products (id, branch_id, product_id, is_available, stock_quantity, min_stock_level)
          VALUES (?, ?, ?, 1, ?, 5)
          ON CONFLICT(branch_id, product_id) DO UPDATE SET stock_quantity = stock_quantity + excluded.stock_quantity, updated_at = datetime('now')
        `).run(uuidv4(), branchId, item.product_id, qty);

        const batchId = uuidv4();
        db.prepare(`
          INSERT INTO inventory_batches (id, branch_id, product_id, batch_number, quantity, expiry_date, cost_price, supplier_id)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(batchId, branchId, item.product_id, item.batch_number || poNumber, qty, item.expiry_date || null, unitCost, supplier_id);

        db.prepare(`
          INSERT INTO stock_movements (id, branch_id, product_id, batch_id, movement_type, quantity, reference_type, reference_id, notes, user_id)
          VALUES (?, ?, ?, ?, 'stock_in', ?, 'purchase_order', ?, ?, ?)
        `).run(uuidv4(), branchId, item.product_id, batchId, qty, poId, `Purchase ${poNumber}`, req.user.id);
      }
    }

    const unpaidBalance = Math.max(0, totalAmount - paid);
    if (unpaidBalance > 0) {
      db.prepare('UPDATE suppliers SET outstanding_balance = outstanding_balance + ? WHERE id = ?')
        .run(unpaidBalance, supplier_id);
    }

    if (paid > 0) {
      db.prepare(`
        INSERT INTO supplier_payments (id, supplier_id, purchase_order_id, amount, payment_method, notes, recorded_by)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(uuidv4(), supplier_id, poId, paid, payment_method, `Initial payment for ${poNumber}`, req.user.id);
    }
  });

  logActivity({ userId: req.user.id, branchId, action: 'CREATE_PURCHASE', entityType: 'purchase_order', entityId: poId });
  res.status(201).json({ purchase_order_id: poId, po_number: poNumber });
});

router.post('/:id/payments', requirePermission('suppliers.manage'), (req, res) => {
  const { amount, payment_method = 'bank', reference_no = '', notes = '' } = req.body || {};
  if (!amount || Number(amount) <= 0) return res.status(400).json({ error: 'Valid amount required' });

  const db = getDb();
  const supplier = db.prepare('SELECT * FROM suppliers WHERE id = ?').get(req.params.id);
  if (!supplier) return res.status(404).json({ error: 'Supplier not found' });

  withTransaction((tx) => {
    tx.prepare(`
      INSERT INTO supplier_payments (id, supplier_id, amount, payment_method, reference_no, notes, recorded_by)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(uuidv4(), supplier.id, Number(amount), payment_method, reference_no, notes, req.user.id);

    tx.prepare('UPDATE suppliers SET outstanding_balance = MAX(0, outstanding_balance - ?) WHERE id = ?')
      .run(Number(amount), supplier.id);
  });

  res.json({ supplier: db.prepare('SELECT * FROM suppliers WHERE id = ?').get(supplier.id) });
});

export default router;
