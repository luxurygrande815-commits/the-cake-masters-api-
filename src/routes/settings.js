import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { getDb, closeDb } from '../db/database.js';
import { authenticate, requireSuperAdmin } from '../middleware/auth.js';
import { logActivity } from '../utils/helpers.js';

const router = express.Router();
router.use(authenticate);

router.get('/', (req, res) => {
  const rows = getDb().prepare('SELECT key, value_json FROM settings').all();
  const settings = {};
  for (const r of rows) {
    try {
      settings[r.key] = JSON.parse(r.value_json);
    } catch {
      settings[r.key] = r.value_json;
    }
  }
  res.json({ settings });
});

router.put('/', requireSuperAdmin, (req, res) => {
  const updates = req.body || {};
  const db = getDb();
  const upsert = db.prepare(`
    INSERT INTO settings (key, value_json, updated_at)
    VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = datetime('now')
  `);

  for (const [k, v] of Object.entries(updates)) {
    upsert.run(k, JSON.stringify(v));
  }

  logActivity({ userId: req.user.id, action: 'UPDATE_SETTINGS', entityType: 'settings', details: Object.keys(updates) });
  res.json({ success: true });
});

router.get('/backups', requireSuperAdmin, (req, res) => {
  fs.mkdirSync(config.backupDir, { recursive: true });
  const files = fs.readdirSync(config.backupDir)
    .filter(f => f.endsWith('.db'))
    .map(f => {
      const stat = fs.statSync(path.join(config.backupDir, f));
      return { filename: f, size_bytes: stat.size, created_at: stat.mtime.toISOString() };
    })
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  res.json({ backups: files });
});

router.post('/backups', requireSuperAdmin, (req, res) => {
  fs.mkdirSync(config.backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filename = `bakery-backup-${stamp}.db`;
  const dest = path.join(config.backupDir, filename);

  // Flush WAL into main DB file before copying
  getDb().exec('PRAGMA wal_checkpoint(TRUNCATE);');
  fs.copyFileSync(config.dbPath, dest);

  logActivity({ userId: req.user.id, action: 'CREATE_BACKUP', entityType: 'backup', details: { filename } });
  res.status(201).json({ filename });
});

router.post('/backups/restore', requireSuperAdmin, (req, res) => {
  const { filename } = req.body || {};
  if (!filename || filename.includes('..') || filename.includes('/') || filename.includes('\\')) {
    return res.status(400).json({ error: 'Valid backup filename is required' });
  }
  const src = path.join(config.backupDir, filename);
  if (!fs.existsSync(src)) {
    return res.status(404).json({ error: 'Backup file not found' });
  }

  closeDb();
  fs.copyFileSync(src, config.dbPath);
  getDb(); // Reopen restored DB

  logActivity({ userId: req.user.id, action: 'RESTORE_BACKUP', entityType: 'backup', details: { filename } });
  res.json({ success: true, restored: filename });
});

export default router;
