import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { initSchema } from './db/schema.js';
import { seedIfEmpty } from './db/seed.js';
import { getDb } from './db/database.js';

import authRoutes from './routes/auth.js';
import branchRoutes from './routes/branches.js';
import staffRoutes from './routes/staff.js';
import productRoutes from './routes/products.js';
import posRoutes from './routes/pos.js';
import cakeOrderRoutes from './routes/cakeOrders.js';
import inventoryRoutes from './routes/inventory.js';
import customerRoutes from './routes/customers.js';
import supplierRoutes from './routes/suppliers.js';
import expenseRoutes from './routes/expenses.js';
import reportRoutes from './routes/reports.js';
import notificationRoutes from './routes/notifications.js';
import settingRoutes from './routes/settings.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function createApp() {
  initSchema();
  seedIfEmpty();

  const app = express();
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
  app.use(cors({ origin: config.corsOrigins.includes('*') ? true : config.corsOrigins }));
  app.use(express.json({ limit: '15mb' }));
  app.use('/uploads', express.static(config.uploadsDir));

  app.get('/api/health', (req, res) => {
    const row = getDb().prepare('SELECT COUNT(*) AS branches FROM branches').get();
    res.json({ status: 'ok', database: 'connected', branches: row.branches, timestamp: new Date().toISOString() });
  });

  app.use('/api/auth', authRoutes);
  app.use('/api/branches', branchRoutes);
  app.use('/api/staff', staffRoutes);
  app.use('/api/products', productRoutes);
  app.use('/api/pos', posRoutes);
  app.use('/api/cake-orders', cakeOrderRoutes);
  app.use('/api/inventory', inventoryRoutes);
  app.use('/api/customers', customerRoutes);
  app.use('/api/suppliers', supplierRoutes);
  app.use('/api/expenses', expenseRoutes);
  app.use('/api/reports', reportRoutes);
  app.use('/api/notifications', notificationRoutes);
  app.use('/api/settings', settingRoutes);

  // Serve built web frontend in production
  const webDist = path.resolve(__dirname, '..', '..', 'web', 'dist');
  if (fs.existsSync(webDist)) {
    app.use(express.static(webDist));
    app.get(/^(?!\/api|\/uploads).*/, (req, res) => {
      res.sendFile(path.join(webDist, 'index.html'));
    });
  }

  app.use((err, req, res, next) => {
    console.error(err);
    res.status(err.status || 500).json({ error: err.message || 'Internal server error' });
  });

  return app;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const app = createApp();
  app.listen(config.port, '0.0.0.0', () => {
    console.log(`Velvet Crumb Central API running at http://localhost:${config.port}`);
  });
}
