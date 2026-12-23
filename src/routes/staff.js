import express from 'express';
import bcrypt from 'bcryptjs';
import { v4 as uuidv4 } from 'uuid';
import { getDb } from '../db/database.js';
import { authenticate, requireSuperAdmin } from '../middleware/auth.js';
import { logActivity } from '../utils/helpers.js';

const router = express.Router();
router.use(authenticate);

router.get('/roles', (req, res) => {
  const db = getDb();
  const roles = db.prepare('SELECT * FROM roles ORDER BY id').all().map(r => ({
    ...r,
    permissions: JSON.parse(r.permissions_json || '[]'),
  }));
  res.json({ roles });
});

router.put('/roles/:id/permissions', requireSuperAdmin, (req, res) => {
  const { id } = req.params;
  const { permissions } = req.body || {};
  if (!Array.isArray(permissions)) {
    return res.status(400).json({ error: 'permissions array is required' });
  }
  const db = getDb();
  const role = db.prepare('SELECT * FROM roles WHERE id = ?').get(id);
  if (!role) return res.status(404).json({ error: 'Role not found' });
  if (role.name === 'super_admin') {
    return res.status(400).json({ error: 'Super Admin always retains full permissions' });
  }

  db.prepare(`UPDATE roles SET permissions_json = ?, updated_at = datetime('now') WHERE id = ?`)
    .run(JSON.stringify(permissions), id);

  logActivity({ userId: req.user.id, action: 'UPDATE_ROLE_PERMISSIONS', entityType: 'role', entityId: id, details: { permissions } });
  res.json({ role: { ...role, permissions } });
});

router.get('/', (req, res) => {
  const db = getDb();
  let sql = `
    SELECT u.id, u.name, u.email, u.phone, u.role_id, u.assigned_branch_id, u.is_active, u.last_login_at, u.created_at,
           r.name AS role_name, r.display_name AS role_display_name,
           b.name AS branch_name
    FROM users u
    JOIN roles r ON r.id = u.role_id
    LEFT JOIN branches b ON b.id = u.assigned_branch_id
  `;
  const params = [];
  if (req.user.role_name !== 'super_admin') {
    sql += ' WHERE u.assigned_branch_id = ?';
    params.push(req.user.assigned_branch_id);
  }
  sql += ' ORDER BY u.created_at DESC';
  res.json({ staff: db.prepare(sql).all(...params) });
});

router.post('/', requireSuperAdmin, (req, res) => {
  const { name, email, phone, password, role_id, assigned_branch_id } = req.body || {};
  if (!name || !email || !password || !role_id) {
    return res.status(400).json({ error: 'name, email, password, and role_id are required' });
  }
  const db = getDb();
  const exists = db.prepare('SELECT id FROM users WHERE LOWER(email) = LOWER(?)').get(email.trim());
  if (exists) return res.status(409).json({ error: 'Email already registered' });

  const id = uuidv4();
  const hash = bcrypt.hashSync(password, 10);
  db.prepare(`
    INSERT INTO users (id, name, email, phone, password_hash, role_id, assigned_branch_id, is_active)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1)
  `).run(id, name.trim(), email.trim().toLowerCase(), phone || null, hash, role_id, assigned_branch_id || null);

  logActivity({ userId: req.user.id, branchId: assigned_branch_id || null, action: 'CREATE_STAFF', entityType: 'user', entityId: id, details: { name, email, role_id } });
  const created = db.prepare(`
    SELECT u.id, u.name, u.email, u.phone, u.role_id, u.assigned_branch_id, u.is_active, u.created_at,
           r.name AS role_name, r.display_name AS role_display_name, b.name AS branch_name
    FROM users u
    JOIN roles r ON r.id = u.role_id
    LEFT JOIN branches b ON b.id = u.assigned_branch_id
    WHERE u.id = ?
  `).get(id);
  res.status(201).json({ staff: created });
});

router.put('/:id', requireSuperAdmin, (req, res) => {
  const { id } = req.params;
  const { name, phone, password, role_id, assigned_branch_id, is_active } = req.body || {};
  const db = getDb();
  const existing = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!existing) return res.status(404).json({ error: 'Staff member not found' });

  const hash = password ? bcrypt.hashSync(password, 10) : existing.password_hash;
  db.prepare(`
    UPDATE users
    SET name = ?, phone = ?, password_hash = ?, role_id = ?, assigned_branch_id = ?, is_active = ?, updated_at = datetime('now')
    WHERE id = ?
  `).run(
    name ?? existing.name,
    phone !== undefined ? phone : existing.phone,
    hash,
    role_id ?? existing.role_id,
    assigned_branch_id !== undefined ? assigned_branch_id : existing.assigned_branch_id,
    is_active !== undefined ? (is_active ? 1 : 0) : existing.is_active,
    id
  );

  logActivity({ userId: req.user.id, action: 'UPDATE_STAFF', entityType: 'user', entityId: id });
  res.json({ success: true });
});

export default router;
