// لایهٔ دیتابیس D1 کنترل سنتر: ساخت خودکار جدول‌ها و توابع کمکی
let schemaReady = null;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, pass_hash TEXT NOT NULL, pass_salt TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user', disabled INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS cf_tokens (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, label TEXT NOT NULL, token_enc TEXT NOT NULL, last4 TEXT NOT NULL,
    account_id TEXT NOT NULL, account_name TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, last_used INTEGER)`,
  `CREATE TABLE IF NOT EXISTS workers (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_id TEXT NOT NULL, account_id TEXT NOT NULL, name TEXT NOT NULL,
    source TEXT NOT NULL, source_label TEXT NOT NULL DEFAULT '', url TEXT NOT NULL DEFAULT '', panel_url TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'unknown', last_http INTEGER, last_check INTEGER, meta TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS activity (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS attempts (key TEXT PRIMARY KEY, count INTEGER NOT NULL, until INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_workers_user ON workers(user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_tokens_user ON cf_tokens(user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_activity_user ON activity(user_id, id)`
];

export function ensureSchema(db) {
  if (!schemaReady) {
    schemaReady = db.batch(SCHEMA.map(sql => db.prepare(sql))).catch(err => { schemaReady = null; throw err; });
  }
  return schemaReady;
}

export function resetSchemaCache() { schemaReady = null; }

export async function getSetting(db, key, fallback = '') {
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first();
  return row ? row.value : fallback;
}

export async function setSetting(db, key, value) {
  await db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .bind(key, String(value)).run();
}

export async function logActivity(db, userId, kind, title, detail = '') {
  await db.prepare('INSERT INTO activity (user_id, kind, title, detail, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(userId, kind, String(title).slice(0, 200), String(detail).slice(0, 500), Date.now()).run();
  // نگه داشتن حداکثر ۵۰۰ رکورد برای هر کاربر
  await db.prepare('DELETE FROM activity WHERE user_id = ? AND id NOT IN (SELECT id FROM activity WHERE user_id = ? ORDER BY id DESC LIMIT 500)')
    .bind(userId, userId).run();
}
