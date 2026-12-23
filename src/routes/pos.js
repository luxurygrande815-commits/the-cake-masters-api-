import express from 'express';
import { v4 as uuidv4 } from 'uuid';
import { getDb, withTransaction } from '../db/database.js';
import { authenticate, requirePermission, resolveBranchId } from '../middleware/auth.js';
import { logActivity, nextDocumentNumber, getSetting, checkAndNotifyLowStock, createNotification } from '../utils/helpers.js';

const router = express.Router();
router.use(authenticate);

function calculateInvoiceLines({ items, invoice_mode, tax_type, discount_amount = 0, db }) {
  let subtotal = 0;
  const computedItems = [];

  for (const item of items) {
    let prod = null;
    let variant = null;
    if (item.product_id && !item.is_custom_item) {
      prod = db.prepare('SELECT * FROM products WHERE id = ?').get(item.product_id);
      if (!prod) throw new Error(`Product not found: ${item.product_id}`);
      if (item.variant_id) {
        variant = db.prepare('SELECT * FROM product_variants WHERE id = ? AND product_id = ?').get(item.variant_id, prod.id);
      }
    }

    const qty = Number(item.quantity || 1);
    const weight = item.weight !== undefined && item.weight !== null ? Number(item.weight) : null;
    const effectiveQty = weight && weight > 0 && item.bill_by_weight ? weight * qty : qty;

    const basePrice = item.unit_price !== undefined && item.unit_price !== null
      ? Number(item.unit_price)
      : Number(prod?.selling_price || 0) + Number(variant?.price_adjustment || 0);

    const costPrice = item.cost_price !== undefined && item.cost_price !== null
      ? Number(item.cost_price)
      : Number(prod?.cost_price || 0) + Number(variant?.cost_adjustment || 0);

    const lineGross = basePrice * effectiveQty;
    const lineDiscount = Number(item.discount_amount || 0);
    const lineNet = Math.max(0, lineGross - lineDiscount);

    subtotal += lineNet;

    const gstRate = invoice_mode === 'GST' && (prod?.tax_category !== 'NON_GST' && prod?.tax_category !== 'EXEMPT')
      ? Number(item.gst_rate ?? prod?.gst_rate ?? 0)
      : 0;

    computedItems.push({
      product_id: prod?.id || null,
      variant_id: variant?.id || null,
      item_name: item.item_name || (variant ? `${prod.name} (${variant.name})` : prod?.name || 'Custom Bakery Item'),
      is_custom_item: item.is_custom_item ? 1 : 0,
      hsn_sac: item.hsn_sac || prod?.hsn_sac || '19059020',
      quantity: qty,
      unit: item.unit || prod?.unit || 'piece',
      weight,
      effectiveQty,
      unit_price: basePrice,
      cost_price: costPrice,
      discount_amount: lineDiscount,
      gst_rate: gstRate,
      line_net: lineNet,
    });
  }

  const invoiceDiscount = Math.min(Number(discount_amount || 0), subtotal);
  let taxable_amount = 0;
  let cgst_amount = 0;
  let sgst_amount = 0;
  let igst_amount = 0;

  for (const line of computedItems) {
    const share = subtotal > 0 ? line.line_net / subtotal : 0;
    const proratedDiscount = invoiceDiscount * share;
    const lineTaxable = Math.max(0, line.line_net - proratedDiscount);
    const lineTax = invoice_mode === 'GST' ? (lineTaxable * line.gst_rate) / 100 : 0;

    let lCgst = 0, lSgst = 0, lIgst = 0;
    if (invoice_mode === 'GST' && lineTax > 0) {
      if (tax_type === 'INTER_STATE') {
        lIgst = lineTax;
      } else {
        lCgst = lineTax / 2;
        lSgst = lineTax / 2;
      }
    }

    line.taxable_amount = Number(lineTaxable.toFixed(2));
    line.cgst_amount = Number(lCgst.toFixed(2));
    line.sgst_amount = Number(lSgst.toFixed(2));
    line.igst_amount = Number(lIgst.toFixed(2));
    line.total_amount = Number((lineTaxable + lineTax).toFixed(2));

    taxable_amount += line.taxable_amount;
    cgst_amount += line.cgst_amount;
    sgst_amount += line.sgst_amount;
    igst_amount += line.igst_amount;
  }

  const total_tax = Number((cgst_amount + sgst_amount + igst_amount).toFixed(2));
  const total_amount = Number((taxable_amount + total_tax).toFixed(2));

  return {
    subtotal: Number(subtotal.toFixed(2)),
    discount_amount: Number(invoiceDiscount.toFixed(2)),
    taxable_amount: Number(taxable_amount.toFixed(2)),
    cgst_amount: Number(cgst_amount.toFixed(2)),
    sgst_amount: Number(sgst_amount.toFixed(2)),
    igst_amount: Number(igst_amount.toFixed(2)),
    total_tax,
    total_amount,
    computedItems,
  };
}

router.get('/invoices', requirePermission('pos.use'), (req, res) => {
  const db = getDb();
  const branchId = resolveBranchId(req, { allowAll: true });
  const { status, invoice_mode, search, limit = 100 } = req.query;

  let sql = `
    SELECT i.*, b.name AS branch_name, b.code AS branch_code, b.gstin AS branch_gstin,
           b.address AS branch_address, b.city AS branch_city, b.state AS branch_state, b.phone AS branch_phone,
           c.name AS customer_name, c.phone AS customer_phone,
           u.name AS cashier_name
    FROM invoices i
    JOIN branches b ON b.id = i.branch_id
    LEFT JOIN customers c ON c.id = i.customer_id
    LEFT JOIN users u ON u.id = i.cashier_id
    WHERE 1=1
  `;
  const params = [];

  if (branchId && branchId !== 'all') {
    sql += ' AND i.branch_id = ?';
    params.push(branchId);
  }
  if (status) {
    sql += ' AND i.status = ?';
    params.push(status);
  }
  if (invoice_mode) {
    sql += ' AND i.invoice_mode = ?';
    params.push(invoice_mode);
  }
  if (search) {
    sql += ' AND (LOWER(i.invoice_number) LIKE LOWER(?) OR LOWER(c.name) LIKE LOWER(?) OR c.phone LIKE ?)';
    const q = `%${search}%`;
    params.push(q, q, q);
  }

  sql += ' ORDER BY i.created_at DESC LIMIT ?';
  params.push(Number(limit));

  const invoices = db.prepare(sql).all(...params);
  res.json({ invoices });
});

router.get('/invoices/:id', requirePermission('pos.use'), (req, res) => {
  const db = getDb();
  const invoice = db.prepare(`
    SELECT i.*, b.name AS branch_name, b.code AS branch_code, b.gstin AS branch_gstin,
           b.address AS branch_address, b.city AS branch_city, b.state AS branch_state, b.state_code AS branch_state_code, b.phone AS branch_phone,
           c.name AS customer_name, c.phone AS customer_phone, c.email AS customer_email, c.address AS customer_address,
           u.name AS cashier_name
    FROM invoices i
    JOIN branches b ON b.id = i.branch_id
    LEFT JOIN customers c ON c.id = i.customer_id
    LEFT JOIN users u ON u.id = i.cashier_id
    WHERE i.id = ?
  `).get(req.params.id);

  if (!invoice) return res.status(404).json({ error: 'Invoice not found' });

  const items = db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ?').all(invoice.id);
  const payments = db.prepare('SELECT * FROM invoice_payments WHERE invoice_id = ? ORDER BY created_at').all(invoice.id);
  res.json({ invoice: { ...invoice, items, payments } });
});

router.post('/invoices', requirePermission('pos.use'), (req, res) => {
  const branchId = resolveBranchId(req);
  if (!branchId) return res.status(400).json({ error: 'Branch is required' });

  const {
    items = [],
    customer_id = null,
    customer_name = null,
    customer_phone = null,
    invoice_mode = 'GST',
    tax_type = 'INTRA_STATE',
    customer_state_code = null,
    discount_amount = 0,
    coupon_code = null,
    payments = [],
    status = 'completed', // 'completed' or 'held'
    notes = '',
    resume_invoice_id = null,
  } = req.body || {};

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'At least one item is required in the bill' });
  }

  const numbering = getSetting('invoice_numbering', { gst_prefix: 'GST', non_gst_prefix: 'INV' });
  const prefix = status === 'held' ? 'HOLD' : (invoice_mode === 'GST' ? numbering.gst_prefix : numbering.non_gst_prefix);

  try {
    const result = withTransaction((db) => {
      // Auto-create or find customer if phone provided
      let resolvedCustomerId = customer_id;
      if (!resolvedCustomerId && customer_phone && customer_name) {
        const existingCust = db.prepare('SELECT id FROM customers WHERE phone = ?').get(customer_phone.trim());
        if (existingCust) {
          resolvedCustomerId = existingCust.id;
        } else {
          resolvedCustomerId = uuidv4();
          db.prepare('INSERT INTO customers (id, name, phone) VALUES (?, ?, ?)').run(
            resolvedCustomerId, customer_name.trim(), customer_phone.trim()
          );
        }
      }

      const calc = calculateInvoiceLines({
        items,
        invoice_mode,
        tax_type: invoice_mode === 'GST' ? tax_type : 'NONE',
        discount_amount,
        db,
      });

      const paid_amount = Number(payments.reduce((sum, p) => sum + Number(p.amount || 0), 0).toFixed(2));
      const balance_amount = Math.max(0, Number((calc.total_amount - paid_amount).toFixed(2)));
      const payment_status = paid_amount >= calc.total_amount && calc.total_amount > 0
        ? 'paid'
        : paid_amount > 0 ? 'partial' : 'unpaid';

      let invoiceId = resume_invoice_id;
      let invoiceNumber;

      if (resume_invoice_id) {
        const held = db.prepare('SELECT * FROM invoices WHERE id = ? AND status = ?').get(resume_invoice_id, 'held');
        if (!held) throw new Error('Held invoice not found');
        invoiceNumber = status === 'held' ? held.invoice_number : nextDocumentNumber(prefix, 'invoices', 'invoice_number');
        db.prepare('DELETE FROM invoice_items WHERE invoice_id = ?').run(resume_invoice_id);
        db.prepare('DELETE FROM invoice_payments WHERE invoice_id = ?').run(resume_invoice_id);
        db.prepare(`
          UPDATE invoices
          SET invoice_number = ?, customer_id = ?, invoice_mode = ?, tax_type = ?, customer_state_code = ?,
              subtotal = ?, discount_amount = ?, coupon_code = ?, taxable_amount = ?,
              cgst_amount = ?, sgst_amount = ?, igst_amount = ?, total_tax = ?, total_amount = ?,
              paid_amount = ?, balance_amount = ?, payment_status = ?, status = ?, notes = ?, updated_at = datetime('now')
          WHERE id = ?
        `).run(
          invoiceNumber, resolvedCustomerId, invoice_mode, invoice_mode === 'GST' ? tax_type : 'NONE', customer_state_code,
          calc.subtotal, calc.discount_amount, coupon_code, calc.taxable_amount,
          calc.cgst_amount, calc.sgst_amount, calc.igst_amount, calc.total_tax, calc.total_amount,
          paid_amount, balance_amount, payment_status, status, notes, invoiceId
        );
      } else {
        invoiceId = uuidv4();
        invoiceNumber = nextDocumentNumber(prefix, 'invoices', 'invoice_number');
        db.prepare(`
          INSERT INTO invoices (
            id, invoice_number, branch_id, customer_id, cashier_id, invoice_mode, tax_type, customer_state_code,
            subtotal, discount_amount, coupon_code, taxable_amount, cgst_amount, sgst_amount, igst_amount,
            total_tax, total_amount, paid_amount, balance_amount, payment_status, status, notes
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          invoiceId, invoiceNumber, branchId, resolvedCustomerId, req.user.id,
          invoice_mode, invoice_mode === 'GST' ? tax_type : 'NONE', customer_state_code,
          calc.subtotal, calc.discount_amount, coupon_code, calc.taxable_amount,
          calc.cgst_amount, calc.sgst_amount, calc.igst_amount, calc.total_tax, calc.total_amount,
          paid_amount, balance_amount, payment_status, status, notes
        );
      }

      const insertItem = db.prepare(`
        INSERT INTO invoice_items (
          id, invoice_id, product_id, variant_id, item_name, is_custom_item, hsn_sac,
          quantity, unit, weight, unit_price, cost_price, discount_amount, gst_rate,
          taxable_amount, cgst_amount, sgst_amount, igst_amount, total_amount
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const line of calc.computedItems) {
        insertItem.run(
          uuidv4(), invoiceId, line.product_id, line.variant_id, line.item_name, line.is_custom_item,
          line.hsn_sac, line.quantity, line.unit, line.weight, line.unit_price, line.cost_price,
          line.discount_amount, line.gst_rate, line.taxable_amount, line.cgst_amount,
          line.sgst_amount, line.igst_amount, line.total_amount
        );

        // Deduct stock atomically only when invoice is completed
        if (status === 'completed' && line.product_id && !line.is_custom_item) {
          db.prepare(`
            UPDATE branch_products
            SET stock_quantity = MAX(0, stock_quantity - ?), updated_at = datetime('now')
            WHERE branch_id = ? AND product_id = ?
          `).run(line.effectiveQty, branchId, line.product_id);

          db.prepare(`
            INSERT INTO stock_movements (id, branch_id, product_id, movement_type, quantity, reference_type, reference_id, notes, user_id)
            VALUES (?, ?, ?, 'sale_deduction', ?, 'invoice', ?, ?, ?)
          `).run(uuidv4(), branchId, line.product_id, -line.effectiveQty, invoiceId, `POS Sale ${invoiceNumber}`, req.user.id);

          checkAndNotifyLowStock(db, branchId, line.product_id);
        }
      }

      const insertPayment = db.prepare(`
        INSERT INTO invoice_payments (id, invoice_id, payment_method, amount, reference_no, is_advance, recorded_by)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      for (const p of payments) {
        if (Number(p.amount) <= 0) continue;
        insertPayment.run(
          uuidv4(), invoiceId, p.payment_method || 'cash', Number(p.amount),
          p.reference_no || null, p.is_advance ? 1 : 0, req.user.id
        );
      }

      if (status === 'completed' && resolvedCustomerId) {
        const pointsEarned = Math.floor(calc.total_amount / 100);
        db.prepare(`
          UPDATE customers
          SET total_spending = total_spending + ?, loyalty_points = loyalty_points + ?, updated_at = datetime('now')
          WHERE id = ?
        `).run(calc.total_amount, pointsEarned, resolvedCustomerId);
      }

      if (status === 'completed' && balance_amount > 0) {
        createNotification({
          branchId,
          type: 'pending_payment',
          title: `Pending Balance on ${invoiceNumber}`,
          message: `Invoice ${invoiceNumber} has a remaining balance of ₹${balance_amount.toFixed(2)}.`,
          severity: 'warning',
          entityType: 'invoice',
          entityId: invoiceId,
        });
      }

      return { invoiceId, invoiceNumber };
    });

    logActivity({
      userId: req.user.id,
      branchId,
      action: status === 'held' ? 'HOLD_INVOICE' : 'CREATE_INVOICE',
      entityType: 'invoice',
      entityId: result.invoiceId,
      details: { invoice_number: result.invoiceNumber },
    });

    const db = getDb();
    const invoice = db.prepare(`
      SELECT i.*, b.name AS branch_name, b.gstin AS branch_gstin, b.address AS branch_address,
             b.city AS branch_city, b.state AS branch_state, b.phone AS branch_phone,
             c.name AS customer_name, c.phone AS customer_phone, u.name AS cashier_name
      FROM invoices i
      JOIN branches b ON b.id = i.branch_id
      LEFT JOIN customers c ON c.id = i.customer_id
      LEFT JOIN users u ON u.id = i.cashier_id
      WHERE i.id = ?
    `).get(result.invoiceId);
    invoice.items = db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ?').all(result.invoiceId);
    invoice.payments = db.prepare('SELECT * FROM invoice_payments WHERE invoice_id = ?').all(result.invoiceId);

    res.status(201).json({ invoice });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/invoices/:id/add-payment', requirePermission('pos.use'), (req, res) => {
  const { amount, payment_method = 'cash', reference_no = null } = req.body || {};
  if (!amount || Number(amount) <= 0) return res.status(400).json({ error: 'Valid payment amount required' });

  const db = getDb();
  const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(req.params.id);
  if (!inv) return res.status(404).json({ error: 'Invoice not found' });

  withTransaction((tx) => {
    tx.prepare(`
      INSERT INTO invoice_payments (id, invoice_id, payment_method, amount, reference_no, recorded_by)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(uuidv4(), inv.id, payment_method, Number(amount), reference_no, req.user.id);

    const newPaid = Number((inv.paid_amount + Number(amount)).toFixed(2));
    const newBal = Math.max(0, Number((inv.total_amount - newPaid).toFixed(2)));
    const newStatus = newBal <= 0 ? 'paid' : 'partial';

    tx.prepare(`
      UPDATE invoices SET paid_amount = ?, balance_amount = ?, payment_status = ?, updated_at = datetime('now')
      WHERE id = ?
    `).run(newPaid, newBal, newStatus, inv.id);
  });

  res.json({ invoice: db.prepare('SELECT * FROM invoices WHERE id = ?').get(inv.id) });
});

router.post('/invoices/:id/refund', requirePermission('pos.refund'), (req, res) => {
  const { reason = 'Customer return / cancellation', restock = true } = req.body || {};
  const db = getDb();
  const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(req.params.id);
  if (!inv) return res.status(404).json({ error: 'Invoice not found' });
  if (inv.status === 'refunded' || inv.status === 'cancelled') {
    return res.status(400).json({ error: `Invoice is already ${inv.status}` });
  }

  withTransaction((tx) => {
    if (inv.status === 'completed' && restock) {
      const items = tx.prepare('SELECT * FROM invoice_items WHERE invoice_id = ?').all(inv.id);
      for (const item of items) {
        if (item.product_id && !item.is_custom_item) {
          const qtyToRestore = item.weight && item.weight > 0 ? item.weight * item.quantity : item.quantity;
          tx.prepare(`
            UPDATE branch_products SET stock_quantity = stock_quantity + ?, updated_at = datetime('now')
            WHERE branch_id = ? AND product_id = ?
          `).run(qtyToRestore, inv.branch_id, item.product_id);

          tx.prepare(`
            INSERT INTO stock_movements (id, branch_id, product_id, movement_type, quantity, reference_type, reference_id, notes, user_id)
            VALUES (?, ?, ?, 'adjustment', ?, 'refund', ?, ?, ?)
          `).run(uuidv4(), inv.branch_id, item.product_id, qtyToRestore, inv.id, `Refund ${inv.invoice_number}: ${reason}`, req.user.id);
        }
      }
    }

    const newStatus = inv.status === 'held' ? 'cancelled' : 'refunded';
    tx.prepare(`
      UPDATE invoices
      SET status = ?, payment_status = ?, refund_reason = ?, refunded_at = datetime('now'), updated_at = datetime('now')
      WHERE id = ?
    `).run(newStatus, newStatus, reason, inv.id);
  });

  logActivity({ userId: req.user.id, branchId: inv.branch_id, action: 'REFUND_INVOICE', entityType: 'invoice', entityId: inv.id, details: { reason } });
  res.json({ invoice: db.prepare('SELECT * FROM invoices WHERE id = ?').get(inv.id) });
});

export default router;
