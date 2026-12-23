import express from 'express';
import { v4 as uuidv4 } from 'uuid';
import { getDb, withTransaction } from '../db/database.js';
import { authenticate, requirePermission, resolveBranchId } from '../middleware/auth.js';
import { logActivity, nextDocumentNumber, getSetting, checkAndNotifyLowStock, createNotification } from '../utils/helpers.js';

const router = express.Router();
router.use(authenticate);

// Branch inventory overview
router.get('/', requirePermission('inventory.view'), (req, res) => {
  const db = getDb();
  const branchId = resolveBranchId(req, { allowAll: true });
  const { product_type, low_stock_only } = req.query;

  let sql = `
    SELECT bp.*, p.name AS product_name, p.sku, p.unit, p.product_type, p.cost_price, p.selling_price,
           c.name AS category_name, b.name AS branch_name, b.code AS branch_code
    FROM branch_products bp
    JOIN products p ON p.id = bp.product_id
    LEFT JOIN categories c ON c.id = p.category_id
    JOIN branches b ON b.id = bp.branch_id
    WHERE p.is_active = 1
  `;
  const params = [];

  if (branchId && branchId !== 'all') {
    sql += ' AND bp.branch_id = ?';
    params.push(branchId);
  }
  if (product_type) {
    sql += ' AND p.product_type = ?';
    params.push(product_type);
  }
  if (low_stock_only === 'true') {
    sql += ' AND bp.stock_quantity <= bp.min_stock_level';
  }

  sql += ' ORDER BY p.name ASC';
  res.json({ inventory: db.prepare(sql).all(...params) });
});

// Stock In / Stock Out / Adjustment
router.post('/adjust', requirePermission('inventory.manage'), (req, res) => {
  const branchId = resolveBranchId(req);
  if (!branchId) return res.status(400).json({ error: 'Branch is required' });

  const {
    product_id, movement_type = 'stock_in', quantity, batch_number = null,
    expiry_date = null, cost_price = null, notes = '', min_stock_level = null,
  } = req.body || {};

  if (!product_id || quantity === undefined || Number(quantity) === 0) {
    return res.status(400).json({ error: 'product_id and non-zero quantity are required' });
  }

  const qty = Number(quantity);
  const delta = ['stock_out', 'wastage', 'damage'].includes(movement_type) ? -Math.abs(qty) : qty;

  withTransaction((db) => {
    const bp = db.prepare('SELECT * FROM branch_products WHERE branch_id = ? AND product_id = ?').get(branchId, product_id);
    if (!bp) {
      db.prepare(`
        INSERT INTO branch_products (id, branch_id, product_id, is_available, stock_quantity, min_stock_level)
        VALUES (?, ?, ?, 1, ?, ?)
      `).run(uuidv4(), branchId, product_id, Math.max(0, delta), Number(min_stock_level ?? 5));
    } else {
      db.prepare(`
        UPDATE branch_products
        SET stock_quantity = MAX(0, stock_quantity + ?),
            min_stock_level = COALESCE(?, min_stock_level),
            updated_at = datetime('now')
        WHERE branch_id = ? AND product_id = ?
      `).run(delta, min_stock_level !== null ? Number(min_stock_level) : null, branchId, product_id);
    }

    let batchId = null;
    if (delta > 0 && batch_number) {
      batchId = uuidv4();
      db.prepare(`
        INSERT INTO inventory_batches (id, branch_id, product_id, batch_number, quantity, expiry_date, cost_price)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(batchId, branchId, product_id, batch_number, delta, expiry_date, Number(cost_price || 0));
    }

    db.prepare(`
      INSERT INTO stock_movements (id, branch_id, product_id, batch_id, movement_type, quantity, reference_type, notes, user_id)
      VALUES (?, ?, ?, ?, ?, ?, 'manual', ?, ?)
    `).run(uuidv4(), branchId, product_id, batchId, movement_type, delta, notes, req.user.id);

    checkAndNotifyLowStock(db, branchId, product_id);
  });

  logActivity({ userId: req.user.id, branchId, action: 'STOCK_ADJUST', entityType: 'product', entityId: product_id, details: { movement_type, delta } });
  res.json({ success: true });
});

// Batches & Expiry Tracking
router.get('/batches', requirePermission('inventory.view'), (req, res) => {
  const db = getDb();
  const branchId = resolveBranchId(req, { allowAll: true });
  let sql = `
    SELECT ib.*, p.name AS product_name, p.sku, p.unit, b.name AS branch_name
    FROM inventory_batches ib
    JOIN products p ON p.id = ib.product_id
    JOIN branches b ON b.id = ib.branch_id
    WHERE ib.quantity > 0
  `;
  const params = [];
  if (branchId && branchId !== 'all') {
    sql += ' AND ib.branch_id = ?';
    params.push(branchId);
  }
  sql += ' ORDER BY ib.expiry_date ASC NULLS LAST, ib.received_at DESC';
  res.json({ batches: db.prepare(sql).all(...params) });
});

// Stock Movements Log
router.get('/movements', requirePermission('inventory.view'), (req, res) => {
  const db = getDb();
  const branchId = resolveBranchId(req, { allowAll: true });
  let sql = `
    SELECT sm.*, p.name AS product_name, p.unit, b.name AS branch_name, u.name AS user_name
    FROM stock_movements sm
    JOIN products p ON p.id = sm.product_id
    JOIN branches b ON b.id = sm.branch_id
    LEFT JOIN users u ON u.id = sm.user_id
  `;
  const params = [];
  if (branchId && branchId !== 'all') {
    sql += ' WHERE sm.branch_id = ?';
    params.push(branchId);
  }
  sql += ' ORDER BY sm.created_at DESC LIMIT 150';
  res.json({ movements: db.prepare(sql).all(...params) });
});

// Wastage & Damaged Records
router.get('/wastage', requirePermission('inventory.view'), (req, res) => {
  const db = getDb();
  const branchId = resolveBranchId(req, { allowAll: true });
  let sql = `
    SELECT w.*, p.name AS product_name, p.unit, b.name AS branch_name, u.name AS recorded_by_name
    FROM wastage_records w
    JOIN products p ON p.id = w.product_id
    JOIN branches b ON b.id = w.branch_id
    LEFT JOIN users u ON u.id = w.recorded_by
  `;
  const params = [];
  if (branchId && branchId !== 'all') {
    sql += ' WHERE w.branch_id = ?';
    params.push(branchId);
  }
  sql += ' ORDER BY w.created_at DESC LIMIT 100';
  res.json({ wastage: db.prepare(sql).all(...params) });
});

router.post('/wastage', requirePermission('inventory.manage'), (req, res) => {
  const branchId = resolveBranchId(req);
  if (!branchId) return res.status(400).json({ error: 'Branch is required' });
  const { product_id, quantity, reason = 'damaged', notes = '' } = req.body || {};
  if (!product_id || !quantity || Number(quantity) <= 0) {
    return res.status(400).json({ error: 'product_id and positive quantity are required' });
  }

  const qty = Number(quantity);
  withTransaction((db) => {
    const prod = db.prepare('SELECT cost_price FROM products WHERE id = ?').get(product_id);
    const costValue = Number(((prod?.cost_price || 0) * qty).toFixed(2));

    db.prepare(`
      INSERT INTO wastage_records (id, branch_id, product_id, quantity, reason, cost_value, notes, recorded_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(uuidv4(), branchId, product_id, qty, reason, costValue, notes, req.user.id);

    db.prepare(`
      UPDATE branch_products SET stock_quantity = MAX(0, stock_quantity - ?), updated_at = datetime('now')
      WHERE branch_id = ? AND product_id = ?
    `).run(qty, branchId, product_id);

    db.prepare(`
      INSERT INTO stock_movements (id, branch_id, product_id, movement_type, quantity, reference_type, notes, user_id)
      VALUES (?, ?, ?, 'wastage', ?, 'wastage', ?, ?)
    `).run(uuidv4(), branchId, product_id, -qty, `${reason}: ${notes}`, req.user.id);

    checkAndNotifyLowStock(db, branchId, product_id);
  });

  res.status(201).json({ success: true });
});

// Inter-Branch Stock Transfers
router.get('/transfers', requirePermission('inventory.view'), (req, res) => {
  const db = getDb();
  const branchId = resolveBranchId(req, { allowAll: true });
  let sql = `
    SELECT st.*, fb.name AS from_branch_name, tb.name AS to_branch_name, u.name AS created_by_name
    FROM stock_transfers st
    JOIN branches fb ON fb.id = st.from_branch_id
    JOIN branches tb ON tb.id = st.to_branch_id
    LEFT JOIN users u ON u.id = st.created_by
  `;
  const params = [];
  if (branchId && branchId !== 'all') {
    sql += ' WHERE st.from_branch_id = ? OR st.to_branch_id = ?';
    params.push(branchId, branchId);
  }
  sql += ' ORDER BY st.created_at DESC';
  const transfers = db.prepare(sql).all(...params);
  const itemStmt = db.prepare(`
    SELECT sti.*, p.name AS product_name, p.sku
    FROM stock_transfer_items sti
    JOIN products p ON p.id = sti.product_id
    WHERE sti.transfer_id = ?
  `);
  res.json({ transfers: transfers.map(t => ({ ...t, items: itemStmt.all(t.id) })) });
});

router.post('/transfers', requirePermission('inventory.transfer'), (req, res) => {
  const { from_branch_id, to_branch_id, items = [], notes = '' } = req.body || {};
  if (!from_branch_id || !to_branch_id || from_branch_id === to_branch_id || items.length === 0) {
    return res.status(400).json({ error: 'Valid source branch, destination branch, and items are required' });
  }

  const numbering = getSetting('invoice_numbering', { transfer_prefix: 'TRF' });
  const transferNumber = nextDocumentNumber(numbering.transfer_prefix || 'TRF', 'stock_transfers', 'transfer_number');
  const transferId = uuidv4();

  withTransaction((db) => {
    db.prepare(`
      INSERT INTO stock_transfers (id, transfer_number, from_branch_id, to_branch_id, status, notes, created_by, received_by, completed_at)
      VALUES (?, ?, ?, ?, 'completed', ?, ?, ?, datetime('now'))
    `).run(transferId, transferNumber, from_branch_id, to_branch_id, notes, req.user.id, req.user.id);

    const insertItem = db.prepare(`
      INSERT INTO stock_transfer_items (id, transfer_id, product_id, quantity, unit)
      VALUES (?, ?, ?, ?, ?)
    `);

    for (const item of items) {
      const qty = Number(item.quantity);
      if (qty <= 0) continue;
      insertItem.run(uuidv4(), transferId, item.product_id, qty, item.unit || 'piece');

      db.prepare(`
        UPDATE branch_products SET stock_quantity = MAX(0, stock_quantity - ?), updated_at = datetime('now')
        WHERE branch_id = ? AND product_id = ?
      `).run(qty, from_branch_id, item.product_id);

      db.prepare(`
        INSERT INTO branch_products (id, branch_id, product_id, is_available, stock_quantity, min_stock_level)
        VALUES (?, ?, ?, 1, ?, 5)
        ON CONFLICT(branch_id, product_id) DO UPDATE SET stock_quantity = stock_quantity + excluded.stock_quantity, updated_at = datetime('now')
      `).run(uuidv4(), to_branch_id, item.product_id, qty);

      db.prepare(`
        INSERT INTO stock_movements (id, branch_id, product_id, movement_type, quantity, reference_type, reference_id, notes, user_id)
        VALUES (?, ?, ?, 'transfer_out', ?, 'stock_transfer', ?, ?, ?)
      `).run(uuidv4(), from_branch_id, item.product_id, -qty, transferId, `Transfer ${transferNumber}`, req.user.id);

      db.prepare(`
        INSERT INTO stock_movements (id, branch_id, product_id, movement_type, quantity, reference_type, reference_id, notes, user_id)
        VALUES (?, ?, ?, 'transfer_in', ?, 'stock_transfer', ?, ?, ?)
      `).run(uuidv4(), to_branch_id, item.product_id, qty, transferId, `Transfer ${transferNumber}`, req.user.id);
    }
  });

  createNotification({
    branchId: to_branch_id,
    type: 'stock_transfer',
    title: `Stock Transfer Received (${transferNumber})`,
    message: `${items.length} item(s) transferred to your branch.`,
    severity: 'info',
    entityType: 'stock_transfer',
    entityId: transferId,
  });

  res.status(201).json({ transfer_id: transferId, transfer_number: transferNumber });
});

// Recipes & Production (Recipe-based ingredient deduction)
router.get('/recipes', requirePermission('inventory.view'), (req, res) => {
  const db = getDb();
  const recipes = db.prepare(`
    SELECT r.*, p.name AS product_name, p.sku
    FROM recipes r
    JOIN products p ON p.id = r.product_id
    ORDER BY p.name
  `).all();
  const ingStmt = db.prepare(`
    SELECT ri.*, p.name AS ingredient_name, p.sku AS ingredient_sku
    FROM recipe_ingredients ri
    JOIN products p ON p.id = ri.ingredient_product_id
    WHERE ri.recipe_id = ?
  `);
  res.json({ recipes: recipes.map(r => ({ ...r, ingredients: ingStmt.all(r.id) })) });
});

router.post('/recipes', requirePermission('inventory.manage'), (req, res) => {
  const { product_id, yield_quantity = 1, yield_unit = 'piece', notes = '', ingredients = [] } = req.body || {};
  if (!product_id || ingredients.length === 0) {
    return res.status(400).json({ error: 'product_id and ingredients are required' });
  }

  withTransaction((db) => {
    const existing = db.prepare('SELECT id FROM recipes WHERE product_id = ?').get(product_id);
    const recipeId = existing ? existing.id : uuidv4();
    if (existing) {
      db.prepare(`UPDATE recipes SET yield_quantity = ?, yield_unit = ?, notes = ?, updated_at = datetime('now') WHERE id = ?`)
        .run(Number(yield_quantity), yield_unit, notes, recipeId);
      db.prepare('DELETE FROM recipe_ingredients WHERE recipe_id = ?').run(recipeId);
    } else {
      db.prepare(`INSERT INTO recipes (id, product_id, yield_quantity, yield_unit, notes) VALUES (?, ?, ?, ?, ?)`)
        .run(recipeId, product_id, Number(yield_quantity), yield_unit, notes);
    }

    const ins = db.prepare(`
      INSERT INTO recipe_ingredients (id, recipe_id, ingredient_product_id, quantity_required, unit)
      VALUES (?, ?, ?, ?, ?)
    `);
    for (const ing of ingredients) {
      ins.run(uuidv4(), recipeId, ing.ingredient_product_id, Number(ing.quantity_required), ing.unit || 'kg');
    }
  });

  res.status(201).json({ success: true });
});

router.post('/production', requirePermission('inventory.production'), (req, res) => {
  const branchId = resolveBranchId(req);
  if (!branchId) return res.status(400).json({ error: 'Branch is required' });

  const { product_id, quantity_produced, actual_ingredients = [], notes = '' } = req.body || {};
  if (!product_id || !quantity_produced || Number(quantity_produced) <= 0) {
    return res.status(400).json({ error: 'product_id and positive quantity_produced are required' });
  }

  const qtyProduced = Number(quantity_produced);

  withTransaction((db) => {
    let ingredientsUsed = actual_ingredients;
    if (ingredientsUsed.length === 0) {
      const recipe = db.prepare('SELECT * FROM recipes WHERE product_id = ?').get(product_id);
      if (recipe) {
        const ratio = qtyProduced / (recipe.yield_quantity || 1);
        const recIngs = db.prepare('SELECT * FROM recipe_ingredients WHERE recipe_id = ?').all(recipe.id);
        ingredientsUsed = recIngs.map(ri => ({
          ingredient_product_id: ri.ingredient_product_id,
          quantity_used: Number((ri.quantity_required * ratio).toFixed(3)),
          unit: ri.unit,
        }));
      }
    }

    const logId = uuidv4();
    db.prepare(`
      INSERT INTO production_logs (id, branch_id, product_id, quantity_produced, actual_ingredients_json, notes, baker_id)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(logId, branchId, product_id, qtyProduced, JSON.stringify(ingredientsUsed), notes, req.user.id);

    // Add produced finished goods to branch stock
    db.prepare(`
      INSERT INTO branch_products (id, branch_id, product_id, is_available, stock_quantity, min_stock_level)
      VALUES (?, ?, ?, 1, ?, 5)
      ON CONFLICT(branch_id, product_id) DO UPDATE SET stock_quantity = stock_quantity + excluded.stock_quantity, updated_at = datetime('now')
    `).run(uuidv4(), branchId, product_id, qtyProduced);

    db.prepare(`
      INSERT INTO stock_movements (id, branch_id, product_id, movement_type, quantity, reference_type, reference_id, notes, user_id)
      VALUES (?, ?, ?, 'production_in', ?, 'production', ?, ?, ?)
    `).run(uuidv4(), branchId, product_id, qtyProduced, logId, `In-house production`, req.user.id);

    // Deduct ingredients
    for (const ing of ingredientsUsed) {
      const usedQty = Number(ing.quantity_used || 0);
      if (usedQty <= 0) continue;
      db.prepare(`
        UPDATE branch_products SET stock_quantity = MAX(0, stock_quantity - ?), updated_at = datetime('now')
        WHERE branch_id = ? AND product_id = ?
      `).run(usedQty, branchId, ing.ingredient_product_id);

      db.prepare(`
        INSERT INTO stock_movements (id, branch_id, product_id, movement_type, quantity, reference_type, reference_id, notes, user_id)
        VALUES (?, ?, ?, 'recipe_deduction', ?, 'production', ?, ?, ?)
      `).run(uuidv4(), branchId, ing.ingredient_product_id, -usedQty, logId, `Used in production`, req.user.id);

      checkAndNotifyLowStock(db, branchId, ing.ingredient_product_id);
    }
  });

  res.status(201).json({ success: true });
});

export default router;
