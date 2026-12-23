import express from 'express';
import { getDb } from '../db/database.js';
import { authenticate, requirePermission, resolveBranchId } from '../middleware/auth.js';

const router = express.Router();
router.use(authenticate);

function buildDateFilter(column, from_date, to_date) {
  if (from_date && to_date) {
    return { clause: ` AND date(${column}) BETWEEN date(?) AND date(?)`, params: [from_date, to_date] };
  }
  return { clause: '', params: [] };
}

router.get('/summary', requirePermission('dashboard.view'), (req, res) => {
  const db = getDb();
  const branchId = resolveBranchId(req, { allowAll: true });
  const { from_date, to_date, period = 'daily' } = req.query;

  const branchClause = branchId && branchId !== 'all' ? ' AND i.branch_id = ?' : '';
  const branchParams = branchId && branchId !== 'all' ? [branchId] : [];
  const df = buildDateFilter('i.created_at', from_date, to_date);

  const salesSummary = db.prepare(`
    SELECT
      COUNT(*) AS invoice_count,
      COALESCE(SUM(i.total_amount), 0) AS total_billed,
      COALESCE(SUM(i.taxable_amount), 0) AS net_revenue,
      COALESCE(SUM(i.total_tax), 0) AS total_gst,
      COALESCE(SUM(i.cgst_amount), 0) AS cgst_total,
      COALESCE(SUM(i.sgst_amount), 0) AS sgst_total,
      COALESCE(SUM(i.igst_amount), 0) AS igst_total,
      COALESCE(SUM(i.discount_amount), 0) AS total_discounts,
      COALESCE(SUM(CASE WHEN i.invoice_mode = 'GST' THEN i.total_amount ELSE 0 END), 0) AS gst_sales,
      COALESCE(SUM(CASE WHEN i.invoice_mode = 'NON_GST' THEN i.total_amount ELSE 0 END), 0) AS non_gst_sales,
      COALESCE(SUM(i.balance_amount), 0) AS pending_receivables
    FROM invoices i
    WHERE i.status = 'completed' ${branchClause} ${df.clause}
  `).get(...branchParams, ...df.params);

  const cogsRow = db.prepare(`
    SELECT COALESCE(SUM(ii.cost_price * (CASE WHEN ii.weight IS NOT NULL AND ii.weight > 0 THEN ii.weight * ii.quantity ELSE ii.quantity END)), 0) AS cogs
    FROM invoice_items ii
    JOIN invoices i ON i.id = ii.invoice_id
    WHERE i.status = 'completed' ${branchClause} ${df.clause}
  `).get(...branchParams, ...df.params);

  const expBranchClause = branchId && branchId !== 'all' ? ' AND e.branch_id = ?' : '';
  const expDf = buildDateFilter('e.expense_date', from_date, to_date);
  const expRow = db.prepare(`
    SELECT COALESCE(SUM(e.amount), 0) AS operating_expenses
    FROM expenses e
    WHERE 1=1 ${expBranchClause} ${expDf.clause}
  `).get(...branchParams, ...expDf.params);

  const wasteBranchClause = branchId && branchId !== 'all' ? ' AND w.branch_id = ?' : '';
  const wasteDf = buildDateFilter('w.created_at', from_date, to_date);
  const wasteRow = db.prepare(`
    SELECT COALESCE(SUM(w.cost_value), 0) AS wastage_cost
    FROM wastage_records w
    WHERE 1=1 ${wasteBranchClause} ${wasteDf.clause}
  `).get(...branchParams, ...wasteDf.params);

  const purBranchClause = branchId && branchId !== 'all' ? ' AND po.branch_id = ?' : '';
  const purDf = buildDateFilter('po.created_at', from_date, to_date);
  const purRow = db.prepare(`
    SELECT COALESCE(SUM(po.total_amount), 0) AS total_purchases
    FROM purchase_orders po
    WHERE 1=1 ${purBranchClause} ${purDf.clause}
  `).get(...branchParams, ...purDf.params);

  const revenue = Number(salesSummary.net_revenue || 0);
  const cogs = Number(cogsRow.cogs || 0);
  const wastageCost = Number(wasteRow.wastage_cost || 0);
  const grossProfit = Number((revenue - cogs - wastageCost).toFixed(2));
  const operatingExpenses = Number(expRow.operating_expenses || 0);
  const netProfit = Number((grossProfit - operatingExpenses).toFixed(2));

  // Period grouping
  let groupExpr = "date(i.created_at)";
  if (period === 'weekly') groupExpr = "strftime('%Y-W%W', i.created_at)";
  else if (period === 'monthly') groupExpr = "strftime('%Y-%m', i.created_at)";
  else if (period === 'annual') groupExpr = "strftime('%Y', i.created_at)";

  const salesTrend = db.prepare(`
    SELECT ${groupExpr} AS period_label,
           COUNT(*) AS bills,
           COALESCE(SUM(i.total_amount), 0) AS total_sales,
           COALESCE(SUM(CASE WHEN i.invoice_mode = 'GST' THEN i.total_amount ELSE 0 END), 0) AS gst_sales,
           COALESCE(SUM(CASE WHEN i.invoice_mode = 'NON_GST' THEN i.total_amount ELSE 0 END), 0) AS non_gst_sales
    FROM invoices i
    WHERE i.status = 'completed' ${branchClause} ${df.clause}
    GROUP BY period_label
    ORDER BY period_label DESC
    LIMIT 30
  `).all(...branchParams, ...df.params);

  const paymentWise = db.prepare(`
    SELECT ip.payment_method, COALESCE(SUM(ip.amount), 0) AS total, COUNT(*) AS tx_count
    FROM invoice_payments ip
    JOIN invoices i ON i.id = ip.invoice_id
    WHERE i.status = 'completed' ${branchClause} ${df.clause}
    GROUP BY ip.payment_method
    ORDER BY total DESC
  `).all(...branchParams, ...df.params);

  const categoryWise = db.prepare(`
    SELECT COALESCE(c.name, 'Custom / Other') AS category_name,
           COALESCE(SUM(ii.quantity), 0) AS units_sold,
           COALESCE(SUM(ii.total_amount), 0) AS revenue
    FROM invoice_items ii
    JOIN invoices i ON i.id = ii.invoice_id
    LEFT JOIN products p ON p.id = ii.product_id
    LEFT JOIN categories c ON c.id = p.category_id
    WHERE i.status = 'completed' ${branchClause} ${df.clause}
    GROUP BY category_name
    ORDER BY revenue DESC
  `).all(...branchParams, ...df.params);

  const productWise = db.prepare(`
    SELECT ii.item_name,
           COALESCE(SUM(ii.quantity), 0) AS units_sold,
           COALESCE(SUM(ii.total_amount), 0) AS revenue,
           COALESCE(SUM(ii.cost_price * ii.quantity), 0) AS cost
    FROM invoice_items ii
    JOIN invoices i ON i.id = ii.invoice_id
    WHERE i.status = 'completed' ${branchClause} ${df.clause}
    GROUP BY ii.item_name
    ORDER BY units_sold DESC
  `).all(...branchParams, ...df.params);

  const expenseBreakdown = db.prepare(`
    SELECT e.category, COALESCE(SUM(e.amount), 0) AS total
    FROM expenses e
    WHERE 1=1 ${expBranchClause} ${expDf.clause}
    GROUP BY e.category
    ORDER BY total DESC
  `).all(...branchParams, ...expDf.params);

  const branchWise = db.prepare(`
    SELECT b.id, b.name, b.code,
           COUNT(i.id) AS bills,
           COALESCE(SUM(i.total_amount), 0) AS total_sales
    FROM branches b
    LEFT JOIN invoices i ON i.branch_id = b.id AND i.status = 'completed' ${df.clause}
    GROUP BY b.id
    ORDER BY total_sales DESC
  `).all(...df.params);

  const slowMoving = db.prepare(`
    SELECT p.name, p.sku, bp.stock_quantity,
           COALESCE((SELECT SUM(ii.quantity) FROM invoice_items ii JOIN invoices i ON i.id = ii.invoice_id WHERE ii.product_id = p.id AND i.status = 'completed' ${branchClause}), 0) AS sold_qty
    FROM products p
    JOIN branch_products bp ON bp.product_id = p.id
    WHERE p.is_active = 1 ${branchId && branchId !== 'all' ? 'AND bp.branch_id = ?' : ''}
    GROUP BY p.id
    ORDER BY sold_qty ASC, bp.stock_quantity DESC
    LIMIT 10
  `).all(...branchParams, ...(branchId && branchId !== 'all' ? [branchId] : []));

  res.json({
    pnl: {
      total_billed: Number(salesSummary.total_billed.toFixed(2)),
      gst_collected: Number(salesSummary.total_gst.toFixed(2)),
      revenue,
      cogs,
      wastage_cost: wastageCost,
      gross_profit: grossProfit,
      operating_expenses: operatingExpenses,
      net_profit: netProfit,
      total_purchases: Number(purRow.total_purchases.toFixed(2)),
    },
    salesSummary,
    salesTrend,
    paymentWise,
    categoryWise,
    bestSelling: productWise.slice(0, 10),
    productWise,
    slowMoving,
    expenseBreakdown,
    branchWise,
  });
});

router.get('/dashboard-widgets', requirePermission('dashboard.view'), (req, res) => {
  const db = getDb();
  const branchId = resolveBranchId(req, { allowAll: true });
  const range = req.query.range || 'week'; // today | week | month | year

  const bClauseInv = branchId && branchId !== 'all' ? ' AND i.branch_id = ?' : '';
  const bClauseCo = branchId && branchId !== 'all' ? ' AND co.branch_id = ?' : '';
  const bClauseBp = branchId && branchId !== 'all' ? ' AND bp.branch_id = ?' : '';
  const bClauseIb = branchId && branchId !== 'all' ? ' AND ib.branch_id = ?' : '';
  const bParam = branchId && branchId !== 'all' ? [branchId] : [];

  const todaySales = db.prepare(`
    SELECT COALESCE(SUM(i.total_amount), 0) AS total
    FROM invoices i
    WHERE i.status = 'completed' AND date(i.created_at) = date('now', 'localtime') ${bClauseInv}
  `).get(...bParam).total;

  const totalRevenue = db.prepare(`
    SELECT COALESCE(SUM(i.total_amount), 0) AS total, COUNT(*) AS cnt
    FROM invoices i
    WHERE i.status = 'completed' ${bClauseInv}
  `).get(...bParam);

  const pendingOrders = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM cake_orders co
    WHERE co.order_status IN ('Pending', 'Confirmed', 'Preparing') ${bClauseCo}
  `).get(...bParam).cnt;

  const totalCakeBookings = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM cake_orders co
    WHERE co.order_status != 'Cancelled' ${bClauseCo}
  `).get(...bParam).cnt;

  const monthSales = db.prepare(`
    SELECT COALESCE(SUM(i.total_amount), 0) AS total
    FROM invoices i
    WHERE i.status = 'completed' AND strftime('%Y-%m', i.created_at) = strftime('%Y-%m', 'now', 'localtime') ${bClauseInv}
  `).get(...bParam).total;

  const targetRow = db.prepare(`SELECT value_json FROM settings WHERE key = 'monthly_sales_target'`).get();
  const monthlyTarget = targetRow ? Number(JSON.parse(targetRow.value_json)) : 600000;

  let trendSql = '';
  if (range === 'today') {
    trendSql = `
      SELECT strftime('%H:00', i.created_at) AS label, COALESCE(SUM(i.total_amount), 0) AS total
      FROM invoices i
      WHERE i.status = 'completed' AND date(i.created_at) = date('now', 'localtime') ${bClauseInv}
      GROUP BY label ORDER BY label ASC
    `;
  } else if (range === 'month') {
    trendSql = `
      SELECT strftime('%d %b', i.created_at) AS label, COALESCE(SUM(i.total_amount), 0) AS total
      FROM invoices i
      WHERE i.status = 'completed' AND date(i.created_at) >= date('now', '-30 days') ${bClauseInv}
      GROUP BY date(i.created_at) ORDER BY date(i.created_at) ASC
    `;
  } else if (range === 'year') {
    trendSql = `
      SELECT strftime('%Y-%m', i.created_at) AS label, COALESCE(SUM(i.total_amount), 0) AS total
      FROM invoices i
      WHERE i.status = 'completed' AND date(i.created_at) >= date('now', '-12 months') ${bClauseInv}
      GROUP BY label ORDER BY label ASC
    `;
  } else {
    trendSql = `
      SELECT strftime('%d %b', i.created_at) AS label, COALESCE(SUM(i.total_amount), 0) AS total
      FROM invoices i
      WHERE i.status = 'completed' AND date(i.created_at) >= date('now', '-7 days') ${bClauseInv}
      GROUP BY date(i.created_at) ORDER BY date(i.created_at) ASC
    `;
  }
  const salesOverview = db.prepare(trendSql).all(...bParam);

  const bestSelling = db.prepare(`
    SELECT ii.item_name, p.photo_url, COALESCE(SUM(ii.total_amount), 0) AS revenue, COALESCE(SUM(ii.quantity), 0) AS units
    FROM invoice_items ii
    JOIN invoices i ON i.id = ii.invoice_id
    LEFT JOIN products p ON p.id = ii.product_id
    WHERE i.status = 'completed' ${bClauseInv}
    GROUP BY ii.item_name
    ORDER BY revenue DESC
    LIMIT 5
  `).all(...bParam);

  const recentInvoices = db.prepare(`
    SELECT i.id, i.invoice_number AS ref_no, i.total_amount AS amount, i.status, i.created_at, 'invoice' AS kind,
           COALESCE(c.name, 'Walk-in') AS subtitle
    FROM invoices i
    LEFT JOIN customers c ON c.id = i.customer_id
    WHERE 1=1 ${bClauseInv}
    ORDER BY i.created_at DESC
    LIMIT 6
  `).all(...bParam);

  const inventoryStatus = db.prepare(`
    SELECT bp.id, p.name, p.unit, bp.stock_quantity, bp.min_stock_level
    FROM branch_products bp
    JOIN products p ON p.id = bp.product_id
    WHERE p.is_active = 1 ${bClauseBp}
    ORDER BY (bp.stock_quantity <= bp.min_stock_level) DESC, bp.stock_quantity ASC
    LIMIT 5
  `).all(...bParam);

  const expiryAlerts = db.prepare(`
    SELECT ib.id, p.name, ib.batch_number, ib.expiry_date,
           CAST(julianday(ib.expiry_date) - julianday('now') AS INTEGER) AS days_left
    FROM inventory_batches ib
    JOIN products p ON p.id = ib.product_id
    WHERE ib.quantity > 0 AND ib.expiry_date IS NOT NULL ${bClauseIb}
    ORDER BY ib.expiry_date ASC
    LIMIT 5
  `).all(...bParam);

  res.json({
    kpis: {
      today_sales: Number(todaySales.toFixed(2)),
      total_revenue: Number(totalRevenue.total.toFixed(2)),
      total_orders: totalRevenue.cnt,
      pending_orders: pendingOrders,
      cake_bookings: totalCakeBookings,
    },
    salesOverview,
    bestSelling,
    recentOrders: recentInvoices,
    inventoryStatus,
    expiryAlerts,
    monthlyPerformance: {
      target: monthlyTarget,
      current: Number(monthSales.toFixed(2)),
      percentage: monthlyTarget > 0 ? Math.min(100, Math.round((monthSales / monthlyTarget) * 100)) : 0,
    },
  });
});

export default router;
