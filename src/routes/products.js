import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import multer from 'multer';
import { v4 as uuidv4 } from 'uuid';
import { config } from '../config.js';
import { getDb, withTransaction } from '../db/database.js';
import { authenticate, requirePermission, resolveBranchId } from '../middleware/auth.js';
import { logActivity } from '../utils/helpers.js';

const router = express.Router();
router.use(authenticate);

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, config.uploadsDir),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || '.jpg') || '.jpg';
    cb(null, `${Date.now()}-${uuidv4().slice(0, 8)}${ext}`);
  },
});
const upload = multer({ storage, limits: { fileSize: 10 * 1024 * 1024 } });

function slugify(str) {
  return String(str).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

// --- Categories & Subcategories ---
router.get('/categories', (req, res) => {
  const db = getDb();
  const categories = db.prepare('SELECT * FROM categories ORDER BY sort_order, name').all();
  const subcategories = db.prepare('SELECT * FROM subcategories ORDER BY name').all();
  const result = categories.map(c => ({
    ...c,
    subcategories: subcategories.filter(s => s.category_id === c.id),
  }));
  res.json({ categories: result });
});

router.post('/categories', requirePermission('products.manage'), (req, res) => {
  const { name, description } = req.body || {};
  if (!name?.trim()) return res.status(400).json({ error: 'Category name is required' });
  const db = getDb();
  const id = `cat-${slugify(name)}-${uuidv4().slice(0, 4)}`;
  db.prepare(`
    INSERT INTO categories (id, name, slug, description, sort_order, is_active)
    VALUES (?, ?, ?, ?, 99, 1)
  `).run(id, name.trim(), slugify(name), description || '');
  res.status(201).json({ category: db.prepare('SELECT * FROM categories WHERE id = ?').get(id) });
});

router.post('/subcategories', requirePermission('products.manage'), (req, res) => {
  const { category_id, name } = req.body || {};
  if (!category_id || !name?.trim()) return res.status(400).json({ error: 'category_id and name are required' });
  const db = getDb();
  const id = `sub-${slugify(name)}-${uuidv4().slice(0, 4)}`;
  db.prepare(`
    INSERT INTO subcategories (id, category_id, name, slug, is_active)
    VALUES (?, ?, ?, ?, 1)
  `).run(id, category_id, name.trim(), slugify(name));
  res.status(201).json({ subcategory: db.prepare('SELECT * FROM subcategories WHERE id = ?').get(id) });
});

// --- Upload Photo ---
router.post('/upload-photo', upload.single('photo'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No image uploaded' });
  res.json({ photo_url: `/uploads/${req.file.filename}` });
});

// --- AI Photo-Based Product Recognition (Single or Bulk) ---
const KEYWORD_RULES = [
  { keywords: ['black forest', 'blackforest'], cat: 'Cakes', sub: 'Black Forest', name: 'Classic Black Forest Cake', unit: 'kg', variants: ['0.5 kg', '1 kg', '2 kg'], tags: ['chocolate', 'cherry', 'classic'] },
  { keywords: ['white forest', 'whiteforest'], cat: 'Cakes', sub: 'White Forest', name: 'White Forest Cream Cake', unit: 'kg', variants: ['0.5 kg', '1 kg', '2 kg'], tags: ['white-chocolate', 'vanilla'] },
  { keywords: ['red velvet', 'redvelvet'], cat: 'Cakes', sub: 'Red Velvet', name: 'Red Velvet Cream Cheese Cake', unit: 'kg', variants: ['0.5 kg', '1 kg', '1.5 kg'], tags: ['red-velvet', 'cream-cheese'] },
  { keywords: ['cheesecake', 'cheese cake'], cat: 'Cakes', sub: 'Cheesecakes', name: 'Baked New York Cheesecake', unit: 'kg', variants: ['0.5 kg', '1 kg'], tags: ['cheesecake', 'premium'] },
  { keywords: ['pineapple'], cat: 'Cakes', sub: 'Pineapple Cakes', name: 'Fresh Pineapple Cream Cake', unit: 'kg', variants: ['0.5 kg', '1 kg'], tags: ['pineapple', 'fruity'] },
  { keywords: ['butterscotch'], cat: 'Cakes', sub: 'Butterscotch Cakes', name: 'Crunchy Butterscotch Cake', unit: 'kg', variants: ['0.5 kg', '1 kg'], tags: ['butterscotch', 'caramel'] },
  { keywords: ['truffle', 'chocolate', 'choco', 'ganache'], cat: 'Cakes', sub: 'Chocolate Cakes', name: 'Belgian Chocolate Truffle Cake', unit: 'kg', variants: ['0.5 kg', '1 kg', '2 kg'], tags: ['chocolate', 'truffle'] },
  { keywords: ['wedding'], cat: 'Cakes', sub: 'Wedding Cakes', name: 'Tiered Designer Wedding Cake', unit: 'kg', variants: ['3 kg', '5 kg'], tags: ['wedding', 'tiered'] },
  { keywords: ['birthday'], cat: 'Cakes', sub: 'Birthday Cakes', name: 'Celebration Birthday Cake', unit: 'kg', variants: ['0.5 kg', '1 kg', '1.5 kg'], tags: ['birthday', 'celebration'] },
  { keywords: ['pastry', 'slice'], cat: 'Pastries', sub: 'Chocolate Pastry', name: 'Signature Chocolate Pastry', unit: 'piece', variants: ['Regular', 'Eggless'], tags: ['pastry', 'single-serve'] },
  { keywords: ['cupcake'], cat: 'Bakery Products', sub: 'Cupcakes', name: 'Frosted Gourmet Cupcake', unit: 'piece', variants: ['Single', 'Box of 6'], tags: ['cupcake', 'party'] },
  { keywords: ['donut', 'doughnut'], cat: 'Bakery Products', sub: 'Donuts', name: 'Glazed Artisanal Donut', unit: 'piece', variants: ['Classic Glazed', 'Chocolate'], tags: ['donut', 'snack'] },
  { keywords: ['muffin'], cat: 'Bakery Products', sub: 'Muffins', name: 'Double Choco Chip Muffin', unit: 'piece', variants: ['Regular', 'Sugar-Free'], tags: ['muffin', 'breakfast'] },
  { keywords: ['brownie'], cat: 'Bakery Products', sub: 'Brownies', name: 'Fudge Walnut Brownie', unit: 'piece', variants: ['Single', 'Box of 4'], tags: ['brownie', 'chocolate'] },
  { keywords: ['croissant'], cat: 'Bakery Products', sub: 'Croissants', name: 'French Butter Croissant', unit: 'piece', variants: ['Plain Butter', 'Chocolate Filled'], tags: ['croissant', 'flaky'] },
  { keywords: ['cookie', 'biscuit'], cat: 'Bakery Products', sub: 'Cookies', name: 'Choco Chunk Butter Cookies', unit: 'kg', variants: ['250 g', '500 g'], tags: ['cookies', 'crispy'] },
  { keywords: ['bread', 'loaf', 'sourdough'], cat: 'Bakery Products', sub: 'Breads', name: 'Artisanal Bakery Loaf', unit: 'piece', variants: ['400 g', '800 g'], tags: ['bread', 'fresh'] },
  { keywords: ['coffee', 'latte', 'cappuccino', 'espresso'], cat: 'Beverages', sub: 'Cold Coffee', name: 'Signature Iced Cold Coffee', unit: 'piece', variants: ['Regular 300ml', 'Large 450ml'], tags: ['coffee', 'beverage'] },
  { keywords: ['shake', 'milkshake'], cat: 'Beverages', sub: 'Milkshakes', name: 'Thick Belgian Chocolate Shake', unit: 'piece', variants: ['300 ml', '450 ml'], tags: ['milkshake', 'cold'] },
  { keywords: ['waffle'], cat: 'Other Categories', sub: 'Waffles', name: 'Crispy Belgian Waffle', unit: 'piece', variants: ['Single', 'Double'], tags: ['waffle', 'dessert'] },
  { keywords: ['hamper', 'gift'], cat: 'Other Categories', sub: 'Gift Hampers', name: 'Festive Bakery Gift Hamper', unit: 'piece', variants: ['Standard', 'Deluxe'], tags: ['gift', 'hamper'] },
];

async function analyzeWithGemini(filePath, mimeType, categories) {
  if (!config.geminiApiKey) return null;
  try {
    const imgBase64 = fs.readFileSync(filePath).toString('base64');
    const taxonomyText = categories.map(c => `${c.name}: ${c.subcategories.map(s => s.name).join(', ')}`).join('\n');
    const prompt = `You are a bakery product catalog assistant. Identify the bakery item in this photo.
Return ONLY valid JSON with keys:
- name (concise appetizing product name)
- category (exact match from taxonomy)
- subcategory (exact match from taxonomy)
- description (1-2 sentence bakery description)
- unit ("piece", "kg", or "litre")
- suggested_variants (array of 2-3 short variant labels like ["0.5 kg", "1 kg"])
- tags (array of 3-5 lowercase tags)
Do NOT include prices, GST rates, or stock quantities.
Taxonomy:
${taxonomyText}`;

    const resp = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${config.geminiApiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{
            parts: [
              { text: prompt },
              { inline_data: { mime_type: mimeType || 'image/jpeg', data: imgBase64 } },
            ],
          }],
        }),
      }
    );
    if (!resp.ok) return null;
    const data = await resp.json();
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return null;
    return JSON.parse(jsonMatch[0]);
  } catch {
    return null;
  }
}

router.post('/ai-recognize', requirePermission('products.ai_add'), upload.array('photos', 20), async (req, res) => {
  const files = req.files || [];
  if (files.length === 0) {
    return res.status(400).json({ error: 'Please upload at least one product photo' });
  }

  const db = getDb();
  const categories = db.prepare('SELECT * FROM categories').all().map(c => ({
    ...c,
    subcategories: db.prepare('SELECT * FROM subcategories WHERE category_id = ?').all(c.id),
  }));

  const suggestions = [];
  for (const file of files) {
    const photo_url = `/uploads/${file.filename}`;
    let aiResult = await analyzeWithGemini(file.path, file.mimetype, categories);

    if (!aiResult) {
      const lowerName = (file.originalname || '').toLowerCase();
      const matched = KEYWORD_RULES.find(r => r.keywords.some(k => lowerName.includes(k))) || {
        cat: 'Cakes',
        sub: 'Designer Cakes',
        name: file.originalname.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ').trim() || 'Artisanal Bakery Creation',
        unit: 'piece',
        variants: ['Regular', 'Eggless'],
        tags: ['bakery', 'fresh'],
      };
      aiResult = {
        name: matched.name.replace(/\b\w/g, ch => ch.toUpperCase()),
        category: matched.cat,
        subcategory: matched.sub,
        description: `Freshly handcrafted ${matched.name.toLowerCase()} prepared with premium bakery ingredients.`,
        unit: matched.unit,
        suggested_variants: matched.variants,
        tags: matched.tags,
      };
    }

    const catObj = categories.find(c => c.name.toLowerCase() === String(aiResult.category || '').toLowerCase()) || categories[0];
    const subObj = catObj?.subcategories.find(s => s.name.toLowerCase() === String(aiResult.subcategory || '').toLowerCase()) || catObj?.subcategories[0];
    const skuPrefix = (catObj?.name || 'PRD').slice(0, 3).toUpperCase();
    const suggestedSku = `VC-${skuPrefix}-${String(Math.floor(1000 + Math.random() * 9000))}`;

    // Explicitly do NOT invent prices, GST classification, or stock!
    suggestions.push({
      temp_id: uuidv4(),
      original_filename: file.originalname,
      photo_url,
      name: aiResult.name,
      category_id: catObj?.id || null,
      category_name: catObj?.name || '',
      subcategory_id: subObj?.id || null,
      subcategory_name: subObj?.name || '',
      description: aiResult.description,
      sku: suggestedSku,
      unit: aiResult.unit || 'piece',
      suggested_variants: aiResult.suggested_variants || [],
      tags: aiResult.tags || [],
      // User must manually confirm these:
      selling_price: null,
      cost_price: null,
      tax_category: null,
      gst_rate: null,
      stock_quantity: null,
      ai_provider: config.geminiApiKey ? 'gemini-vision' : 'smart-taxonomy-analyzer',
    });
  }

  res.json({ suggestions });
});

// --- Products CRUD ---
router.get('/', (req, res) => {
  const db = getDb();
  const branchId = resolveBranchId(req, { allowAll: true });
  const { category_id, subcategory_id, search, include_inactive } = req.query;

  let sql = `
    SELECT p.*, c.name AS category_name, s.name AS subcategory_name
    FROM products p
    LEFT JOIN categories c ON c.id = p.category_id
    LEFT JOIN subcategories s ON s.id = p.subcategory_id
    WHERE 1=1
  `;
  const params = [];

  if (!include_inactive) {
    sql += ' AND p.is_active = 1';
  }
  if (category_id) {
    sql += ' AND p.category_id = ?';
    params.push(category_id);
  }
  if (subcategory_id) {
    sql += ' AND p.subcategory_id = ?';
    params.push(subcategory_id);
  }
  if (search) {
    sql += ' AND (LOWER(p.name) LIKE LOWER(?) OR LOWER(p.sku) LIKE LOWER(?) OR LOWER(p.barcode) LIKE LOWER(?))';
    const q = `%${search}%`;
    params.push(q, q, q);
  }

  sql += ' ORDER BY p.created_at DESC';
  const products = db.prepare(sql).all(...params);

  const variantsStmt = db.prepare('SELECT * FROM product_variants WHERE product_id = ? AND is_active = 1');
  const bpStmt = branchId && branchId !== 'all'
    ? db.prepare('SELECT * FROM branch_products WHERE product_id = ? AND branch_id = ?')
    : db.prepare('SELECT bp.*, b.name AS branch_name FROM branch_products bp JOIN branches b ON b.id = bp.branch_id WHERE bp.product_id = ?');

  const enriched = products.map(p => {
    const variants = variantsStmt.all(p.id);
    const branchStock = branchId && branchId !== 'all' ? bpStmt.get(p.id, branchId) : bpStmt.all(p.id);
    return {
      ...p,
      tags: JSON.parse(p.tags_json || '[]'),
      variants,
      branch_stock: branchStock || null,
      stock_quantity: branchId && branchId !== 'all' ? (branchStock?.stock_quantity ?? 0) : undefined,
      is_available: branchId && branchId !== 'all' ? Boolean(branchStock?.is_available ?? 1) : undefined,
    };
  });

  res.json({ products: enriched });
});

router.post('/', requirePermission('products.manage'), (req, res) => {
  const {
    name, sku, barcode, category_id, subcategory_id, description, photo_url,
    selling_price, cost_price, gst_rate, tax_category, hsn_sac, unit, product_type,
    tags = [], variants = [], branch_allocations = [],
  } = req.body || {};

  if (!name || !sku || selling_price === undefined || selling_price === null || cost_price === undefined || cost_price === null) {
    return res.status(400).json({ error: 'name, sku, selling_price, and cost_price are required' });
  }
  if (!tax_category || gst_rate === undefined || gst_rate === null) {
    return res.status(400).json({ error: 'tax_category and gst_rate must be explicitly confirmed' });
  }

  const productId = uuidv4();
  withTransaction((db) => {
    db.prepare(`
      INSERT INTO products (
        id, name, sku, barcode, category_id, subcategory_id, description, photo_url,
        selling_price, cost_price, gst_rate, tax_category, hsn_sac, unit, product_type, tags_json, is_active
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
    `).run(
      productId, name.trim(), sku.trim(), barcode || null, category_id || null, subcategory_id || null,
      description || '', photo_url || null, Number(selling_price), Number(cost_price),
      Number(gst_rate), tax_category, hsn_sac || '19059020', unit || 'piece',
      product_type || 'finished_cake', JSON.stringify(tags)
    );

    const insertVariant = db.prepare(`
      INSERT INTO product_variants (id, product_id, name, sku_suffix, price_adjustment, cost_adjustment, weight_value, weight_unit)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const v of variants) {
      if (!v.name) continue;
      insertVariant.run(
        uuidv4(), productId, v.name, v.sku_suffix || '',
        Number(v.price_adjustment || 0), Number(v.cost_adjustment || 0),
        v.weight_value ? Number(v.weight_value) : null, v.weight_unit || null
      );
    }

    const branches = db.prepare('SELECT id FROM branches').all();
    const allocMap = new Map((branch_allocations || []).map(a => [a.branch_id, a]));
    const insertBP = db.prepare(`
      INSERT INTO branch_products (id, branch_id, product_id, is_available, stock_quantity, min_stock_level)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    for (const b of branches) {
      const alloc = allocMap.get(b.id);
      insertBP.run(
        uuidv4(), b.id, productId,
        alloc ? (alloc.is_available !== false ? 1 : 0) : 1,
        alloc ? Number(alloc.stock_quantity || 0) : 0,
        alloc ? Number(alloc.min_stock_level || 5) : 5
      );
    }
  });

  logActivity({ userId: req.user.id, action: 'CREATE_PRODUCT', entityType: 'product', entityId: productId, details: { name, sku } });
  const product = getDb().prepare('SELECT * FROM products WHERE id = ?').get(productId);
  res.status(201).json({ product });
});

router.put('/:id', requirePermission('products.manage'), (req, res) => {
  const { id } = req.params;
  const db = getDb();
  const existing = db.prepare('SELECT * FROM products WHERE id = ?').get(id);
  if (!existing) return res.status(404).json({ error: 'Product not found' });

  const {
    name, sku, barcode, category_id, subcategory_id, description, photo_url,
    selling_price, cost_price, gst_rate, tax_category, hsn_sac, unit, product_type,
    tags, is_active,
  } = req.body || {};

  db.prepare(`
    UPDATE products
    SET name = ?, sku = ?, barcode = ?, category_id = ?, subcategory_id = ?, description = ?, photo_url = ?,
        selling_price = ?, cost_price = ?, gst_rate = ?, tax_category = ?, hsn_sac = ?, unit = ?,
        product_type = ?, tags_json = ?, is_active = ?, updated_at = datetime('now')
    WHERE id = ?
  `).run(
    name ?? existing.name,
    sku ?? existing.sku,
    barcode !== undefined ? barcode : existing.barcode,
    category_id !== undefined ? category_id : existing.category_id,
    subcategory_id !== undefined ? subcategory_id : existing.subcategory_id,
    description !== undefined ? description : existing.description,
    photo_url !== undefined ? photo_url : existing.photo_url,
    selling_price !== undefined ? Number(selling_price) : existing.selling_price,
    cost_price !== undefined ? Number(cost_price) : existing.cost_price,
    gst_rate !== undefined ? Number(gst_rate) : existing.gst_rate,
    tax_category ?? existing.tax_category,
    hsn_sac ?? existing.hsn_sac,
    unit ?? existing.unit,
    product_type ?? existing.product_type,
    tags !== undefined ? JSON.stringify(tags) : existing.tags_json,
    is_active !== undefined ? (is_active ? 1 : 0) : existing.is_active,
    id
  );

  logActivity({ userId: req.user.id, action: 'UPDATE_PRODUCT', entityType: 'product', entityId: id });
  res.json({ product: db.prepare('SELECT * FROM products WHERE id = ?').get(id) });
});

export default router;
