import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { getDb } from '../db/database.js';

export function authenticate(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) {
    return res.status(401).json({ error: 'Authentication required' });
  }

  try {
    const payload = jwt.verify(token, config.jwtSecret);
    const db = getDb();
    const user = db.prepare(`
      SELECT u.id, u.name, u.email, u.phone, u.role_id, u.assigned_branch_id, u.is_active,
             r.name AS role_name, r.display_name AS role_display_name, r.permissions_json
      FROM users u
      JOIN roles r ON r.id = u.role_id
      WHERE u.id = ?
    `).get(payload.userId);

    if (!user || !user.is_active) {
      return res.status(401).json({ error: 'Account is inactive or not found' });
    }

    user.permissions = JSON.parse(user.permissions_json || '[]');
    req.user = user;
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired session token' });
  }
}

export function hasPermission(user, perm) {
  if (!user) return false;
  if (user.role_name === 'super_admin' || user.permissions.includes('*')) return true;
  return user.permissions.includes(perm);
}

export function requirePermission(perm) {
  return (req, res, next) => {
    if (!hasPermission(req.user, perm)) {
      return res.status(403).json({ error: `Permission denied: requires ${perm}` });
    }
    next();
  };
}

export function requireSuperAdmin(req, res, next) {
  if (req.user?.role_name !== 'super_admin') {
    return res.status(403).json({ error: 'Super Admin access required' });
  }
  next();
}

/**
 * Resolves the effective branchId for the current request.
 * Branch-restricted staff can only act on their assigned branch.
 * Super Admin can pass ?branch_id=... or body.branch_id or 'all' (for read queries).
 */
export function resolveBranchId(req, { allowAll = false } = {}) {
  const requested = req.query.branch_id || req.body?.branch_id || req.headers['x-branch-id'];
  if (req.user.role_name === 'super_admin') {
    if (allowAll && (!requested || requested === 'all')) return 'all';
    if (requested && requested !== 'all') return requested;
    const db = getDb();
    const first = db.prepare('SELECT id FROM branches WHERE is_active = 1 ORDER BY created_at LIMIT 1').get();
    return first?.id || null;
  }
  if (!req.user.assigned_branch_id) {
    return null;
  }
  return req.user.assigned_branch_id;
}
