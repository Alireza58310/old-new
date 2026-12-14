// احراز هویت: ثبت‌نام، ورود، نشست‌ها و محدودیت تلاش ناموفق
import { EMAIL_RE, hashPassword, verifyPassword, randomToken, randomId, sha256Hex, safeEqual, json } from './util.js';
import { getSetting, logActivity } from './store.js';

const COOKIE = 'cc_s';
const SESSION_MS = 30 * 24 * 3600 * 1000;
const MAX_FAILS = 6;
const LOCK_MS = 15 * 60 * 1000;

export function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(/;\s*/)) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i)] = part.slice(i + 1);
  }
  return out;
}

export function sessionCookie(value, maxAgeSec) {
  return `${COOKIE}=${value}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}`;
}

export async function currentUser(db, request) {
  const raw = parseCookies(request.headers.get('cookie'))[COOKIE];
  if (!raw || raw.length > 100) return null;
  const id = await sha256Hex(raw);
  const row = await db.prepare(
    'SELECT u.id, u.email, u.role, u.disabled, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?'
  ).bind(id).first();
  if (!row || row.disabled || row.expires_at < Date.now()) return null;
  return { id: row.id, email: row.email, role: row.role, sessionId: id };
}

async function createSession(db, userId) {
  const raw = randomToken(32);
  await db.prepare('INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
    .bind(await sha256Hex(raw), userId, Date.now() + SESSION_MS, Date.now()).run();
  await db.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(Date.now()).run();
  return raw;
}

async function throttled(db, key) {
  const row = await db.prepare('SELECT count, until FROM attempts WHERE key = ?').bind(key).first();
  return Boolean(row && row.count >= MAX_FAILS && row.until > Date.now());
}

async function noteFail(db, key) {
  const row = await db.prepare('SELECT count, until FROM attempts WHERE key = ?').bind(key).first();
  const fresh = !row || row.until < Date.now();
  const count = fresh ? 1 : row.count + 1;
  await db.prepare('INSERT INTO attempts (key, count, until) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET count = excluded.count, until = excluded.until')
    .bind(key, count, Date.now() + LOCK_MS).run();
}

async function clearFails(db, key) {
  await db.prepare('DELETE FROM attempts WHERE key = ?').bind(key).run();
}

function checkPassword(pw) {
  const p = String(pw || '');
  if (p.length < 10) return 'رمز عبور حداقل ۱۰ نویسه باشد';
  if (p.length > 200) return 'رمز عبور خیلی طولانی است';
  if (!/[A-Za-z]/.test(p) || !/\d/.test(p)) return 'رمز عبور باید هم حرف و هم عدد داشته باشد';
  return '';
}

export async function register(db, env, body, ip) {
  const email = String(body.email || '').trim().toLowerCase();
  if (!EMAIL_RE.test(email)) return json({ success: false, message: 'ایمیل معتبر نیست' }, 400);
  const bad = checkPassword(body.password);
  if (bad) return json({ success: false, message: bad }, 400);
  if (await throttled(db, 'reg:' + ip)) return json({ success: false, message: 'تلاش زیاد؛ کمی بعد دوباره امتحان کن' }, 429);

  const count = (await db.prepare('SELECT COUNT(*) AS n FROM users').first()).n;
  let role = 'user';
  if (count === 0) {
    // اولین کاربر ادمین می‌شود؛ اگر کلید نصب (SETUP_KEY) تنظیم شده باشد باید آن را بدهد
    role = 'admin';
    if (env.SETUP_KEY && !safeEqual(body.setupKey || '', env.SETUP_KEY)) {
      await noteFail(db, 'reg:' + ip);
      return json({ success: false, message: 'کلید نصب (Setup Key) درست نیست' }, 403);
    }
  } else if ((await getSetting(db, 'registration_open', '0')) !== '1') {
    return json({ success: false, message: 'ثبت‌نام بسته است؛ از ادمین بخواه حسابت را بسازد' }, 403);
  }
  const exists = await db.prepare('SELECT id FROM users WHERE email = ?').bind(email).first();
  if (exists) return json({ success: false, message: 'این ایمیل قبلاً ثبت شده است' }, 409);

  const { hash, salt } = await hashPassword(body.password);
  const id = randomId();
  await db.prepare('INSERT INTO users (id, email, pass_hash, pass_salt, role, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(id, email, hash, salt, role, Date.now()).run();
  await logActivity(db, id, 'auth', 'حساب ساخته شد', role === 'admin' ? 'ادمین' : 'کاربر');
  const raw = await createSession(db, id);
  return json({ success: true, user: { id, email, role } }, 200, { 'Set-Cookie': sessionCookie(raw, SESSION_MS / 1000) });
}

export async function login(db, body, ip) {
  const email = String(body.email || '').trim().toLowerCase();
  const keys = ['login:ip:' + ip, 'login:em:' + email];
  for (const k of keys) {
    if (await throttled(db, k)) return json({ success: false, message: 'تلاش ناموفق زیاد بود؛ ۱۵ دقیقه بعد دوباره امتحان کن' }, 429);
  }
  const row = await db.prepare('SELECT id, email, role, disabled, pass_hash, pass_salt FROM users WHERE email = ?').bind(email).first();
  // برای جلوگیری از لو رفتن وجود ایمیل، در هر حالت یک بار هش محاسبه می‌شود
  const ok = row ? await verifyPassword(String(body.password || ''), row.pass_hash, row.pass_salt)
    : (await verifyPassword(String(body.password || ''), 'x', 'AAAAAAAAAAAAAAAAAAAAAA'), false);
  if (!row || !ok || row.disabled) {
    for (const k of keys) await noteFail(db, k);
    return json({ success: false, message: row && row.disabled ? 'این حساب غیرفعال است' : 'ایمیل یا رمز عبور درست نیست' }, 401);
  }
  for (const k of keys) await clearFails(db, k);
  const raw = await createSession(db, row.id);
  await logActivity(db, row.id, 'auth', 'ورود به حساب');
  return json({ success: true, user: { id: row.id, email: row.email, role: row.role } }, 200, { 'Set-Cookie': sessionCookie(raw, SESSION_MS / 1000) });
}

export async function logout(db, user) {
  if (user) await db.prepare('DELETE FROM sessions WHERE id = ?').bind(user.sessionId).run();
  return json({ success: true }, 200, { 'Set-Cookie': sessionCookie('', 0) });
}

export async function changePassword(db, user, body) {
  const row = await db.prepare('SELECT pass_hash, pass_salt FROM users WHERE id = ?').bind(user.id).first();
  if (!row || !(await verifyPassword(String(body.oldPassword || ''), row.pass_hash, row.pass_salt))) {
    return json({ success: false, message: 'رمز فعلی درست نیست' }, 400);
  }
  const bad = checkPassword(body.newPassword);
  if (bad) return json({ success: false, message: bad }, 400);
  const { hash, salt } = await hashPassword(body.newPassword);
  await db.prepare('UPDATE users SET pass_hash = ?, pass_salt = ? WHERE id = ?').bind(hash, salt, user.id).run();
  // بقیهٔ نشست‌ها بسته می‌شود
  await db.prepare('DELETE FROM sessions WHERE user_id = ? AND id != ?').bind(user.id, user.sessionId).run();
  await logActivity(db, user.id, 'auth', 'رمز عبور تغییر کرد');
  return json({ success: true });
}
