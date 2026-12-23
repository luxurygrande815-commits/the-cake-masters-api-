import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..', '..');

export const config = {
  port: Number(process.env.PORT || 4000),
  jwtSecret: process.env.JWT_SECRET || 'velvet-crumb-bakery-super-secret-jwt-key-2026',
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',
  dbPath: process.env.DB_PATH || path.join(ROOT_DIR, 'backend', 'data', 'bakery.db'),
  backupDir: process.env.BACKUP_DIR || path.join(ROOT_DIR, 'backend', 'backups'),
  uploadsDir: process.env.UPLOADS_DIR || path.join(ROOT_DIR, 'backend', 'uploads'),
  geminiApiKey: process.env.GEMINI_API_KEY || '',
  corsOrigins: process.env.CORS_ORIGINS ? process.env.CORS_ORIGINS.split(',') : ['*'],
};
