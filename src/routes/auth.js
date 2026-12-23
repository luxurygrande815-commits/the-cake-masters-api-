import express from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { v4 as uuidv4 } from 'uuid';
import { config } from '../config.js';
import { getDb } from '../db/database.js';
import { authenticate, resolveBranchId } from '../middleware/auth.js';
import { logActivity } from '../utils/helpers.js';

const router = express.Router();

router.post('/login', (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required' });
  }

  const db = getDb();
  const user = db.prepare(`
    SELECT u.*, r.name AS role_name, r.display_name AS role_display_name, r.permissions_json,
           b.name AS branch_name, b.code AS branch_code
    FROM users u
    JOIN roles r ON r.id = u.role_id
    LEFT JOIN branches b ON b.id = u.assigned_branch_id
    WHERE LOWER(u.email) = LOWER(?)
  `).get(email.trim());

  const ip = req.ip || req.headers['x-forwarded-for'] || 'unknown';
  const ua = req.headers['user-agent'] || 'unknown';

  if (!user || !bcrypt.compareSync(password, user.password_hash)) {
    db.prepare(`
      INSERT INTO login_history (id, user_id, email, branch_id, ip_address, user_agent, status)
      VALUES (?, ?, ?, ?, ?, ?, 'failed')
    `).run(uuidv4(), user?.id || null, email.trim(), user?.assigned_branch_id || null, String(ip), String(ua));
    return res.status(401).json({ error: 'Invalid email or password' });
  }

  if (!user.is_active) {
    return res.status(403).json({ error: 'Your account has been deactivated. Contact Super Admin.' });
  }

  db.prepare(`UPDATE users SET last_login_at = datetime('now') WHERE id = ?`).run(user.id);
  db.prepare(`
    INSERT INTO login_history (id, user_id, email, branch_id, ip_address, user_agent, status)
    VALUES (?, ?, ?, ?, ?, ?, 'success')
  `).run(uuidv4(), user.id, user.email, user.assigned_branch_id || null, String(ip), String(ua));

  logActivity({
    userId: user.id,
    branchId: user.assigned_branch_id,
    action: 'LOGIN',
    entityType: 'user',
    entityId: user.id,
  });

  const token = jwt.sign({ userId: user.id, role: user.role_name }, config.jwtSecret, {
    expiresIn: config.jwtExpiresIn,
  });

  res.json({
    token,
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      phone: user.phone,
      role_id: user.role_id,
      role_name: user.role_name,
      role_display_name: user.role_display_name,
      permissions: JSON.parse(user.permissions_json || '[]'),
      assigned_branch_id: user.assigned_branch_id,
      branch_name: user.branch_name,
      branch_code: user.branch_code,
    },
  });
});

router.get('/me', authenticate, (req, res) => {
  res.json({ user: req.user });
});

router.get('/login-history', authenticate, (req, res) => {
  const db = getDb();
  const branchId = resolveBranchId(req, { allowAll: true });
  let sql = `
    SELECT lh.*, u.name AS user_name, b.name AS branch_name
    FROM login_history lh
    LEFT JOIN users u ON u.id = lh.user_id
    LEFT JOIN branches b ON b.id = lh.branch_id
  `;
  const params = [];
  if (branchId && branchId !== 'all') {
    sql += ' WHERE lh.branch_id = ?';
    params.push(branchId);
  }
  sql += ' ORDER BY lh.created_at DESC LIMIT 100';
  res.json({ history: db.prepare(sql).all(...params) });
});

router.get('/activity-logs', authenticate, (req, res) => {
  const db = getDb();
  const branchId = resolveBranchId(req, { allowAll: true });
  let sql = `
    SELECT al.*, u.name AS user_name, b.name AS branch_name
    FROM activity_logs al
    LEFT JOIN users u ON u.id = al.user_id
    LEFT JOIN branches b ON b.id = al.branch_id
  `;
  const params = [];
  if (branchId && branchId !== 'all') {
    sql += ' WHERE al.branch_id = ?';
    params.push(branchId);
  }
  sql += ' ORDER BY al.created_at DESC LIMIT 150';
  res.json({ logs: db.prepare(sql).all(...params) });
});

export default router;
