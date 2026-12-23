import bcrypt from 'bcryptjs';
import { v4 as uuidv4 } from 'uuid';
import { getDb, withTransaction } from './database.js';

const DEFAULT_CATEGORIES = [
  {
    name: 'Cakes',
    description: 'Signature celebration, designer, and classic cakes',
    sort_order: 1,
    subcategories: [
      'Birthday Cakes', 'Wedding Cakes', 'Anniversary Cakes', 'Designer Cakes',
      'Photo Cakes', 'Theme Cakes', 'Chocolate Cakes', 'Black Forest',
      'White Forest', 'Red Velvet', 'Pineapple Cakes', 'Butterscotch Cakes',
      'Fruit Cakes', 'Cheesecakes', 'Cupcakes', 'Custom Cakes',
      'Fondant Cakes', 'Truffle Cakes', 'Mousse Cakes', 'Mango Cakes', 'Dry Fruit Cakes',
    ],
  },
  {
    name: 'Pastries',
    description: 'Freshly layered single-serve pastries and slices',
    sort_order: 2,
    subcategories: [
      'Chocolate Pastry', 'Pineapple Pastry', 'Black Forest Pastry', 'White Forest Pastry',
      'Red Velvet Pastry', 'Butterscotch Pastry', 'Truffle Pastry', 'Strawberry Pastry',
      'Cheesecake Pastry', 'Fresh Fruit Pastry', 'Mango Pastry', 'Vanilla Pastry', 'Kiwi Pastry',
    ],
  },
  {
    name: 'Bakery Products',
    description: 'Artisanal breads, savouries, cookies, and baked treats',
    sort_order: 3,
    subcategories: [
      'Donuts', 'Muffins', 'Cupcakes', 'Brownies', 'Cookies', 'Breads',
      'Buns', 'Garlic Bread', 'Croissants', 'Puffs', 'Rolls', 'Sandwiches',
      'Samosa', 'Veg Puff', 'Paneer Puff', 'Pizza Slice', 'Khari', 'Toast',
    ],
  },
  {
    name: 'Beverages',
    description: 'Specialty coffees, teas, shakes, and refreshing coolers',
    sort_order: 4,
    subcategories: [
      'Cold Coffee', 'Hot Coffee', 'Cappuccino', 'Espresso', 'Latte', 'Tea',
      'Green Tea', 'Milkshakes', 'Chocolate Shakes', 'Strawberry Shakes',
      'Mango Shakes', 'Fresh Juices', 'Mocktails', 'Lemonade', 'Soft Drinks',
      'Vanilla Shakes', 'Oreo Shakes', 'Kitkat Shakes', 'Banana Shakes',
      'Masala Chai', 'Hot Chocolate', 'Iced Tea', 'Lassi', 'Smoothies',
    ],
  },
  {
    name: 'Other Categories',
    description: 'Waffles, desserts, hampers, and party essentials',
    sort_order: 5,
    subcategories: [
      'Waffles', 'Pancakes', 'Ice Creams', 'Chocolates', 'Desserts',
      'Puddings', 'Gift Hampers', 'Party Supplies', 'Seasonal Products',
      'Brownie Sundae', 'Ice Cream Sundae', 'Macarons', 'Fudge',
    ],
  },
];

const ROLE_DEFINITIONS = [
  {
    id: 'role-super-admin',
    name: 'super_admin',
    display_name: 'Super Admin / Owner',
    description: 'Full access to all branches, settings, reports, staff permissions, and backups',
    permissions: ['*'],
  },
  {
    id: 'role-branch-manager',
    name: 'branch_manager',
    display_name: 'Branch Manager',
    description: 'Manage assigned branch operations, POS, inventory, staff, expenses, and reports',
    permissions: [
      'dashboard.view', 'pos.use', 'pos.refund', 'pos.discount',
      'products.view', 'products.manage', 'products.ai_add',
      'cake_orders.view', 'cake_orders.manage',
      'inventory.view', 'inventory.manage', 'inventory.transfer',
      'customers.view', 'customers.manage',
      'suppliers.view', 'suppliers.manage',
      'expenses.view', 'expenses.manage',
      'reports.view', 'notifications.view', 'closing.manage',
    ],
  },
  {
    id: 'role-cashier',
    name: 'cashier',
    display_name: 'Cashier',
    description: 'POS billing, custom cake order booking, and customer lookup',
    permissions: [
      'dashboard.view', 'pos.use', 'pos.discount',
      'products.view', 'cake_orders.view', 'cake_orders.manage',
      'customers.view', 'customers.manage', 'notifications.view',
    ],
  },
  {
    id: 'role-baker',
    name: 'baker',
    display_name: 'Baker',
    description: 'View and update cake orders, record production and recipe consumption',
    permissions: [
      'dashboard.view', 'products.view',
      'cake_orders.view', 'cake_orders.manage',
      'inventory.view', 'inventory.production', 'notifications.view',
    ],
  },
  {
    id: 'role-inventory-manager',
    name: 'inventory_manager',
    display_name: 'Inventory Manager',
    description: 'Manage stock, batches, expiry, wastage, suppliers, purchases, and transfers',
    permissions: [
      'dashboard.view', 'products.view', 'products.manage', 'products.ai_add',
      'inventory.view', 'inventory.manage', 'inventory.transfer', 'inventory.production',
      'suppliers.view', 'suppliers.manage', 'notifications.view',
    ],
  },
  {
    id: 'role-accountant',
    name: 'accountant',
    display_name: 'Accountant',
    description: 'View financial reports, GST/Non-GST sales, expenses, purchases, and P&L',
    permissions: [
      'dashboard.view', 'expenses.view', 'expenses.manage',
      'suppliers.view', 'reports.view', 'reports.export',
      'notifications.view', 'closing.manage',
    ],
  },
];

function slugify(str) {
  return str.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

const STANDARD_CAKE_WEIGHTS = [
  { label: '0.5 Kg', weight: 0.5, price: 320 },
  { label: '1 Kg', weight: 1, price: 650 },
  { label: '1.5 Kg', weight: 1.5, price: 980 },
  { label: '2 Kg', weight: 2, price: 1300 },
  { label: '3 Kg', weight: 3, price: 1950 },
  { label: '3.5 Kg', weight: 3.5, price: 2280 },
  { label: '4 Kg', weight: 4, price: 2600 },
  { label: '5 Kg', weight: 5, price: 3250 },
];

const PREMIUM_CAKE_WEIGHTS = [
  { label: '0.5 Kg', weight: 0.5, price: 450 },
  { label: '1 Kg', weight: 1, price: 900 },
  { label: '1.5 Kg', weight: 1.5, price: 1350 },
  { label: '2 Kg', weight: 2, price: 1800 },
  { label: '3 Kg', weight: 3, price: 2700 },
  { label: '3.5 Kg', weight: 3.5, price: 3150 },
  { label: '4 Kg', weight: 4, price: 3600 },
  { label: '5 Kg', weight: 5, price: 4500 },
];

function buildMenuCatalog() {
  const items = [];

  const standardCakes = [
    'Birthday Cakes', 'Wedding Cakes', 'Anniversary Cakes', 'Theme Cakes',
    'Chocolate Cakes', 'Black Forest', 'White Forest', 'Red Velvet',
    'Pineapple Cakes', 'Butterscotch Cakes', 'Fruit Cakes', 'Cheesecakes',
    'Custom Cakes', 'Mango Cakes', 'Dry Fruit Cakes',
  ];
  const premiumCakes = [
    'Designer Cakes', 'Photo Cakes', 'Fondant Cakes', 'Truffle Cakes', 'Mousse Cakes',
  ];

  let idx = 1;
  for (const name of standardCakes) {
    items.push({
      name,
      sku: `SH-CAKE-${String(idx++).padStart(3, '0')}`,
      cat: 'Cakes',
      sub: name,
      price: 650,
      cost: 280,
      gst: 5,
      hsn: '19059020',
      unit: 'kg',
      type: 'finished_cake',
      stock: 10,
      variants: STANDARD_CAKE_WEIGHTS.map(w => ({
        name: w.label,
        sku_suffix: `-${w.label.replace(/\s+/g, '').toUpperCase()}`,
        price_adjustment: w.price - 650,
        cost_adjustment: Math.round((w.price - 650) * 0.42),
        weight_value: w.weight,
        weight_unit: 'kg',
      })),
    });
  }
  for (const name of premiumCakes) {
    items.push({
      name,
      sku: `SH-CAKE-${String(idx++).padStart(3, '0')}`,
      cat: 'Cakes',
      sub: name,
      price: 900,
      cost: 380,
      gst: 5,
      hsn: '19059020',
      unit: 'kg',
      type: 'finished_cake',
      stock: 8,
      variants: PREMIUM_CAKE_WEIGHTS.map(w => ({
        name: w.label,
        sku_suffix: `-${w.label.replace(/\s+/g, '').toUpperCase()}`,
        price_adjustment: w.price - 900,
        cost_adjustment: Math.round((w.price - 900) * 0.42),
        weight_value: w.weight,
        weight_unit: 'kg',
      })),
    });
  }

  const pastries = [
    ['Chocolate Pastry', 105], ['Pineapple Pastry', 120], ['Black Forest Pastry', 135],
    ['White Forest Pastry', 90], ['Red Velvet Pastry', 105], ['Butterscotch Pastry', 120],
    ['Truffle Pastry', 135], ['Strawberry Pastry', 90], ['Cheesecake Pastry', 105],
    ['Fresh Fruit Pastry', 120], ['Mango Pastry', 135], ['Vanilla Pastry', 90], ['Kiwi Pastry', 105],
  ];
  pastries.forEach(([name, price], i) => {
    items.push({
      name,
      sku: `SH-PAST-${String(i + 1).padStart(3, '0')}`,
      cat: 'Pastries',
      sub: name,
      price,
      cost: Math.round(price * 0.4),
      gst: 5,
      hsn: '19059020',
      unit: 'piece',
      type: 'pastry',
      stock: 24,
    });
  });

  const bakery = [
    ['Donuts', 57], ['Muffins', 86], ['Cupcakes', 131], ['Brownies', 132],
    ['Cookies', 75], ['Breads', 78], ['Buns', 149], ['Garlic Bread', 124],
    ['Croissants', 93], ['Puffs', 70], ['Rolls', 37], ['Sandwiches', 116],
    ['Samosa', 111], ['Veg Puff', 62], ['Paneer Puff', 55], ['Pizza Slice', 108],
    ['Khari', 129], ['Toast', 54],
  ];
  bakery.forEach(([name, price], i) => {
    items.push({
      name,
      sku: `SH-BAK-${String(i + 1).padStart(3, '0')}`,
      cat: 'Bakery Products',
      sub: name,
      price,
      cost: Math.round(price * 0.42),
      gst: 5,
      hsn: '19059090',
      unit: 'piece',
      type: 'bakery_product',
      stock: 30,
    });
  });

  const bevGroups = [
    { names: ['Cold Coffee', 'Hot Coffee', 'Cappuccino', 'Espresso', 'Latte'], sizes: [90, 110, 140] },
    { names: ['Green Tea', 'Milkshakes', 'Masala Chai', 'Hot Chocolate', 'Iced Tea', 'Lassi', 'Smoothies'], sizes: [70, 90, 120] },
    { names: ['Chocolate Shakes', 'Strawberry Shakes', 'Mango Shakes', 'Vanilla Shakes', 'Oreo Shakes', 'Kitkat Shakes', 'Banana Shakes'], sizes: [100, 120, 150] },
    { names: ['Fresh Juices', 'Mocktails', 'Lemonade'], sizes: [80, 100, 130] },
  ];
  let bevIdx = 1;
  for (const grp of bevGroups) {
    for (const name of grp.names) {
      const [sm, md, lg] = grp.sizes;
      items.push({
        name,
        sku: `SH-BEV-${String(bevIdx++).padStart(3, '0')}`,
        cat: 'Beverages',
        sub: name,
        price: md,
        cost: Math.round(md * 0.35),
        gst: 5,
        hsn: '22029990',
        unit: 'piece',
        type: 'beverage',
        stock: 40,
        variants: [
          { name: 'Small', sku_suffix: '-S', price_adjustment: sm - md, cost_adjustment: -8 },
          { name: 'Medium', sku_suffix: '-M', price_adjustment: 0, cost_adjustment: 0 },
          { name: 'Large', sku_suffix: '-L', price_adjustment: lg - md, cost_adjustment: 10 },
        ],
      });
    }
  }
  items.push({
    name: 'Tea',
    sku: `SH-BEV-${String(bevIdx++).padStart(3, '0')}`,
    cat: 'Beverages',
    sub: 'Tea',
    price: 30,
    cost: 10,
    gst: 5,
    hsn: '22029990',
    unit: 'piece',
    type: 'beverage',
    stock: 60,
  });

  const others = [
    ['Waffles', 91], ['Pancakes', 132], ['Ice Creams', 173], ['Chocolates', 214],
    ['Desserts', 255], ['Puddings', 296], ['Gift Hampers', 337], ['Party Supplies', 378],
    ['Seasonal Products', 69], ['Brownie Sundae', 110], ['Ice Cream Sundae', 151],
    ['Macarons', 192], ['Fudge', 233],
  ];
  others.forEach(([name, price], i) => {
    items.push({
      name,
      sku: `SH-OTH-${String(i + 1).padStart(3, '0')}`,
      cat: 'Other Categories',
      sub: name,
      price,
      cost: Math.round(price * 0.42),
      gst: 5,
      hsn: '19059090',
      unit: 'piece',
      type: 'bakery_product',
      stock: 20,
    });
  });

  return items;
}

function getPhotoForItem(item) {
  const n = (item.name || '').toLowerCase();
  if (item.cat === 'Cakes') {
    if (n.includes('black forest') || n.includes('white forest') || n.includes('red velvet') || n.includes('fruit') || n.includes('pineapple') || n.includes('mango') || n.includes('cheese')) {
      return '/uploads/cake-classic.jpg';
    }
    return '/uploads/cake-chocolate.jpg';
  }
  if (item.cat === 'Pastries') return '/uploads/pastry-slice.jpg';
  if (item.cat === 'Bakery Products') return '/uploads/bakery-treats.jpg';
  if (item.cat === 'Beverages') return '/uploads/beverages-cafe.jpg';
  return '/uploads/desserts-waffles.jpg';
}

function ensureCategoriesAndMenu(db) {
  const insertCat = db.prepare(`
    INSERT OR IGNORE INTO categories (id, name, slug, description, sort_order, is_active)
    VALUES (?, ?, ?, ?, ?, 1)
  `);
  const insertSub = db.prepare(`
    INSERT OR IGNORE INTO subcategories (id, category_id, name, slug, is_active)
    VALUES (?, ?, ?, ?, 1)
  `);

  for (const cat of DEFAULT_CATEGORIES) {
    const existingCat = db.prepare('SELECT id FROM categories WHERE name = ?').get(cat.name);
    const catId = existingCat ? existingCat.id : `cat-${slugify(cat.name)}`;
    insertCat.run(catId, cat.name, slugify(cat.name), cat.description, cat.sort_order);

    for (const subName of cat.subcategories) {
      const subId = `sub-${slugify(cat.name)}-${slugify(subName)}`;
      insertSub.run(subId, catId, subName, slugify(subName));
    }
  }

  const branches = db.prepare('SELECT id FROM branches').all();
  const menuItems = buildMenuCatalog();

  const insertProd = db.prepare(`
    INSERT INTO products (
      id, name, sku, category_id, subcategory_id, description, photo_url,
      selling_price, cost_price, gst_rate, tax_category, hsn_sac, unit, product_type, tags_json, is_active
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'GST', ?, ?, ?, ?, 1)
  `);
  const insertVariant = db.prepare(`
    INSERT INTO product_variants (id, product_id, name, sku_suffix, price_adjustment, cost_adjustment, weight_value, weight_unit)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertBP = db.prepare(`
    INSERT OR IGNORE INTO branch_products (id, branch_id, product_id, is_available, stock_quantity, min_stock_level)
    VALUES (?, ?, ?, 1, ?, 5)
  `);
  const updatePhoto = db.prepare(`UPDATE products SET photo_url = ? WHERE id = ? AND (photo_url IS NULL OR photo_url = '')`);

  for (const item of menuItems) {
    const photoUrl = getPhotoForItem(item);
    const exists = db.prepare('SELECT id FROM products WHERE sku = ?').get(item.sku);
    if (exists) {
      updatePhoto.run(photoUrl, exists.id);
      continue;
    }

    const catRow = db.prepare('SELECT id FROM categories WHERE name = ?').get(item.cat);
    const subRow = db.prepare('SELECT id FROM subcategories WHERE category_id = ? AND name = ?').get(catRow?.id, item.sub);
    const pid = uuidv4();

    insertProd.run(
      pid,
      item.name,
      item.sku,
      catRow?.id || null,
      subRow?.id || null,
      `Freshly crafted ${item.name} from Sweet Haven Bakery.`,
      photoUrl,
      item.price,
      item.cost,
      item.gst,
      item.hsn,
      item.unit,
      item.type,
      JSON.stringify([item.cat.toLowerCase(), 'menu'])
    );

    if (item.variants) {
      for (const v of item.variants) {
        insertVariant.run(
          uuidv4(), pid, v.name, v.sku_suffix || '',
          v.price_adjustment || 0, v.cost_adjustment || 0,
          v.weight_value || null, v.weight_unit || null
        );
      }
    }

    for (const b of branches) {
      insertBP.run(uuidv4(), b.id, pid, item.stock);
    }
  }
}

export function seedIfEmpty() {
  const db = getDb();
  const existing = db.prepare('SELECT COUNT(*) AS cnt FROM roles').get();

  if (existing.cnt > 0) {
    withTransaction(() => {
      ensureCategoriesAndMenu(db);
      db.prepare(`INSERT OR REPLACE INTO settings (key, value_json, updated_at) VALUES ('business_name', ?, datetime('now'))`).run(JSON.stringify('The Cake Masters'));
      db.prepare(`INSERT OR REPLACE INTO settings (key, value_json, updated_at) VALUES ('tagline', ?, datetime('now'))`).run(JSON.stringify('CAKE SHOP'));
      db.prepare(`INSERT OR REPLACE INTO settings (key, value_json, updated_at) VALUES ('logo_url', ?, datetime('now'))`).run(JSON.stringify('/uploads/shop-logo.jpg'));
    });
    return;
  }

  withTransaction(() => {
    const insertRole = db.prepare(`
      INSERT INTO roles (id, name, display_name, description, permissions_json, is_system)
      VALUES (?, ?, ?, ?, ?, 1)
    `);
    for (const role of ROLE_DEFINITIONS) {
      insertRole.run(
        role.id,
        role.name,
        role.display_name,
        role.description,
        JSON.stringify(role.permissions)
      );
    }

    const defaultSettings = {
      business_name: 'The Cake Masters',
      tagline: 'CAKE SHOP',
      logo_url: '/uploads/shop-logo.jpg',
      currency: 'INR',
      currency_symbol: '₹',
      default_gstin: '27AABCV1234F1Z5',
      default_state_code: '27',
      monthly_sales_target: 600000,
      tax_settings: {
        gst_enabled: true,
        default_gst_rate: 5,
        prices_inclusive_of_gst: false,
        non_gst_footer: 'Composition / Non-GST Estimate Invoice - Not a Tax Invoice',
        gst_footer: 'Thank you for celebrating with us! Subject to local jurisdiction.',
      },
      invoice_numbering: {
        gst_prefix: 'GST',
        non_gst_prefix: 'INV',
        cake_order_prefix: 'CKO',
        po_prefix: 'PO',
        transfer_prefix: 'TRF',
      },
      invoice_templates: {
        default_format: 'thermal_80mm',
        show_hsn: true,
        show_customer_gstin: true,
        show_qr_upi: true,
      },
      payment_methods: ['cash', 'upi', 'card', 'online'],
      printer_settings: {
        paper_width_mm: 80,
        auto_print: false,
        copies: 1,
      },
      date_time_format: 'DD/MM/YYYY hh:mm A',
    };

    const insertSetting = db.prepare('INSERT INTO settings (key, value_json) VALUES (?, ?)');
    for (const [k, v] of Object.entries(defaultSettings)) {
      insertSetting.run(k, JSON.stringify(v));
    }

    const branch1Id = 'branch-mumbai-bandra';
    const branch2Id = 'branch-pune-kp';

    db.prepare(`
      INSERT INTO branches (id, code, name, address, city, state, state_code, phone, email, gstin, is_active)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
    `).run(
      branch1Id, 'MUM-01', 'Sweet Haven Bakery - Bandra West',
      '14 Pali Hill Road, Bandra West', 'Mumbai', 'Maharashtra', '27',
      '+91 98201 11223', 'bandra@velvetcrumb.in', '27AABCV1234F1Z5'
    );

    db.prepare(`
      INSERT INTO branches (id, code, name, address, city, state, state_code, phone, email, gstin, is_active)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
    `).run(
      branch2Id, 'PUN-01', 'Sweet Haven Bakery - Koregaon Park',
      'Lane 7, Koregaon Park', 'Pune', 'Maharashtra', '27',
      '+91 98201 44556', 'pune@velvetcrumb.in', '27AABCV1234F1Z5'
    );

    const adminHash = bcrypt.hashSync('Admin@123', 10);
    const staffHash = bcrypt.hashSync('Staff@123', 10);

    const adminId = 'user-super-admin';
    const managerId = 'user-branch-manager-1';
    const cashierId = 'user-cashier-1';
    const bakerId = 'user-baker-1';

    const insertUser = db.prepare(`
      INSERT INTO users (id, name, email, phone, password_hash, role_id, assigned_branch_id, is_active)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1)
    `);
    insertUser.run(adminId, 'Aarav Mehta (Owner)', 'admin@velvetcrumb.in', '+91 98200 00001', adminHash, 'role-super-admin', null);
    insertUser.run(managerId, 'Priya Sharma', 'priya@velvetcrumb.in', '+91 98200 00002', staffHash, 'role-branch-manager', branch1Id);
    insertUser.run(cashierId, 'Rohan Verma', 'rohan@velvetcrumb.in', '+91 98200 00003', staffHash, 'role-cashier', branch1Id);
    insertUser.run(bakerId, 'Chef Kabir Khan', 'kabir@velvetcrumb.in', '+91 98200 00004', staffHash, 'role-baker', branch1Id);

    db.prepare('UPDATE branches SET manager_id = ? WHERE id = ?').run(managerId, branch1Id);

    ensureCategoriesAndMenu(db);

    const rawItems = [
      { name: 'Maida (Flour)', sku: 'SH-RAW-001', unit: 'kg', cost: 48, price: 60, stock: 5, min: 10 },
      { name: 'Butter', sku: 'SH-RAW-002', unit: 'kg', cost: 480, price: 550, stock: 2, min: 4 },
      { name: 'Fresh Cream', sku: 'SH-RAW-003', unit: 'kg', cost: 240, price: 300, stock: 3, min: 5 },
      { name: 'Belgian Chocolate', sku: 'SH-RAW-004', unit: 'kg', cost: 780, price: 950, stock: 1, min: 5 },
      { name: 'Sugar', sku: 'SH-RAW-005', unit: 'kg', cost: 44, price: 55, stock: 10, min: 8 },
    ];
    const otherCat = db.prepare('SELECT id FROM categories WHERE name = ?').get('Other Categories');
    const insRaw = db.prepare(`
      INSERT INTO products (id, name, sku, category_id, description, selling_price, cost_price, gst_rate, tax_category, hsn_sac, unit, product_type, is_active)
      VALUES (?, ?, ?, ?, 'Bakery raw material', ?, ?, 5, 'GST', '19059090', ?, 'raw_material', 1)
    `);
    const insRawBP = db.prepare(`
      INSERT INTO branch_products (id, branch_id, product_id, is_available, stock_quantity, min_stock_level)
      VALUES (?, ?, ?, 1, ?, ?)
    `);
    for (const r of rawItems) {
      const rid = uuidv4();
      insRaw.run(rid, r.name, r.sku, otherCat?.id || null, r.price, r.cost, r.unit);
      insRawBP.run(uuidv4(), branch1Id, rid, r.stock, r.min);
      insRawBP.run(uuidv4(), branch2Id, rid, r.stock + 4, r.min);
    }

    db.prepare(`
      INSERT INTO suppliers (id, name, contact_person, phone, email, address, gstin, products_supplied, outstanding_balance)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
    `).run(
      uuidv4(),
      'FineBake Ingredients Pvt Ltd',
      'Suresh Nair',
      '+91 98205 66778',
      'orders@finebake.in',
      'Andheri East, Mumbai',
      '27AABCF5678K1Z2',
      'Belgian Chocolate, Dairy Cream, Flour, Packaging Boxes'
    );
  });
}
