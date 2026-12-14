// تست کنترل سنتر با D1 واقعی (SQLite داخلی Node) و کلادفلر/گیت‌هاب ساختگی. اجرا: npm run test:center
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const entry = process.env.CENTER_ENTRY || '../center/src/index.js';
const { default: center } = await import(entry);
const panelBundle = fs.readFileSync(path.join(root, 'dist', 'panel.js'));
const panelManifest = JSON.parse(fs.readFileSync(path.join(root, 'dist', 'panel.json'), 'utf8'));

// ── D1 ساختگی روی SQLite ───────────────────────────────────────────────────
function makeD1() {
  const db = new DatabaseSync(':memory:');
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    first: async () => db.prepare(sql).get(...args) || null,
    all: async () => ({ results: db.prepare(sql).all(...args).map(r => ({ ...r })) }),
    run: async () => { const i = db.prepare(sql).run(...args); return { meta: { changes: Number(i.changes) } }; }
  });
  return { prepare: sql => stmt(sql), batch: async list => Promise.all(list.map(s => s.run())), raw: db };
}

// ── کلادفلر و گیت‌هاب ساختگی ───────────────────────────────────────────────
const ACC = 'a'.repeat(32);
const CF_TOKEN = 'cfut_' + 'T'.repeat(40);
let calls = [];
let d1Counter = 0, kvCounter = 0;
function installMock() {
  calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url); const method = init.method || 'GET';
    calls.push({ url: u, method, body: init.body, auth: init.headers && init.headers.Authorization });
    const ok = result => new Response(JSON.stringify({ success: true, result }), { status: 200 });
    // گیت‌هاب
    if (u.includes('/alis-tune/dist/panel.json')) return new Response(JSON.stringify(panelManifest), { status: 200 });
    if (u.includes('/alis-tune/dist/panel.js')) return new Response(panelBundle, { status: 200 });
    if (u.includes('cmliu/edgetunnel')) return new Response('export default { async fetch(){ return new Response("edge"); } };', { status: 200 });
    // کلادفلر
    if (u.endsWith('/accounts?per_page=50')) return init.headers.Authorization.includes('BADTOKEN')
      ? new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: 'Authentication error' }] }), { status: 403 })
      : ok([{ id: ACC, name: 'Test Account' }]);
    if (/\/workers\/scripts\/[^/]+$/.test(u) && method === 'GET') return new Response(JSON.stringify({ success: false, errors: [{ code: 10007, message: 'not found' }] }), { status: 404 });
    if (/\/workers\/scripts\/[^/]+$/.test(u) && (method === 'PUT' || method === 'DELETE')) return ok({});
    if (u.endsWith('/workers/subdomain')) return ok({ subdomain: 'demo' });
    if (u.endsWith('/subdomain') && method === 'POST') return ok({ enabled: true });
    if (u.endsWith('/schedules')) return ok({});
    if (u.endsWith('/d1/database') && method === 'POST') return ok({ uuid: 'd1-' + (++d1Counter) });
    if (/\/d1\/database\/[^/]+\/query$/.test(u)) return ok([{ results: [{ value: 'panel-0123456789abcdef01234567' }] }]);
    if (/\/d1\/database\/[^/]+$/.test(u) && method === 'DELETE') return ok({});
    if (u.endsWith('/storage/kv/namespaces') && method === 'POST') return ok({ id: 'kv-' + (++kvCounter) });
    if (/\/storage\/kv\/namespaces\/[^/]+$/.test(u) && method === 'DELETE') return ok({});
    if (u.includes('.workers.dev')) return new Response('ok', { status: 200 });
    return new Response(JSON.stringify({ success: false, errors: [{ code: 1, message: 'unmocked ' + method + ' ' + u }] }), { status: 500 });
  };
}

// ── کمکی‌های درخواست ───────────────────────────────────────────────────────
const env = { DB: makeD1(), APP_SECRET: 'unit-test-secret', SETUP_KEY: 'setup-key-123', BRAND: 'alireza-tune', __sleep: async () => {} };
const pending = [];
const ctx = { waitUntil: p => pending.push(p) };
let ipN = 10;
async function call(method, p, { body, cookie, headers = {}, ip, noCsrf } = {}) {
  const h = { 'cf-connecting-ip': ip || ('7.7.7.' + (ipN++)), ...headers };
  if (cookie) h.cookie = cookie;
  if (body !== undefined) h['content-type'] = 'application/json';
  if (method !== 'GET' && !noCsrf) h['x-cc'] = '1';
  const res = await center.fetch(new Request('https://center.test' + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  return res;
}
const jcall = async (...a) => { const r = await call(...a); return { status: r.status, data: await r.json(), res: r }; };
async function stream(method, p, opts) {
  const r = await call(method, p, opts);
  const text = await r.text();
  const lines = text.trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  return { status: r.status, logs: lines.filter(l => l.type === 'log'), result: lines.find(l => l.type === 'result') };
}
const cookieOf = res => String(res.headers.get('set-cookie') || '').split(';')[0];

let passed = 0;
const ok = n => { passed++; console.log('  ✓ ' + n); };
const PASS = 'Sup3rSecret99';
installMock();

// ۱) راه‌اندازی اولیه و ادمین
{
  let s = await jcall('GET', '/api/session');
  assert.equal(s.data.needsSetup, true); assert.equal(s.data.user, null);
  let r = await jcall('POST', '/api/register', { body: { email: 'admin@example.com', password: PASS, setupKey: 'wrong' } });
  assert.equal(r.status, 403);
  r = await jcall('POST', '/api/register', { body: { email: 'admin@example.com', password: 'short1', setupKey: 'setup-key-123' } });
  assert.equal(r.status, 400);
  r = await jcall('POST', '/api/register', { body: { email: 'admin@example.com', password: PASS, setupKey: 'setup-key-123' } });
  assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.user.role, 'admin');
  globalThis.ADMIN = cookieOf(r.res);
  assert.match(r.res.headers.get('set-cookie'), /HttpOnly/); assert.match(r.res.headers.get('set-cookie'), /SameSite=Strict/);
  s = await jcall('GET', '/api/session', { cookie: ADMIN });
  assert.equal(s.data.user.email, 'admin@example.com'); assert.equal(s.data.needsSetup, false);
  // رمز با PBKDF2 هش شده و متن ساده نیست
  const row = env.DB.raw.prepare('SELECT pass_hash FROM users').get();
  assert.ok(row.pass_hash && !row.pass_hash.includes(PASS));
  ok('ثبت‌نام ادمین با Setup Key، رمز قوی و کوکی امن');
}

// ۲) ورود، خروج، محدودیت تلاش و CSRF
{
  let r = await jcall('POST', '/api/login', { body: { email: 'admin@example.com', password: 'wrong-pass-1' }, ip: '9.9.9.9' });
  assert.equal(r.status, 401);
  r = await jcall('POST', '/api/login', { body: { email: 'admin@example.com', password: PASS } });
  assert.equal(r.status, 200);
  const c = cookieOf(r.res);
  r = await jcall('POST', '/api/logout', { cookie: c, body: {} });
  r = await jcall('GET', '/api/dashboard', { cookie: c });
  assert.equal(r.status, 401, 'نشست باید بسته شده باشد');
  for (let i = 0; i < 6; i++) await jcall('POST', '/api/login', { body: { email: 'x@example.com', password: 'nope-nope-1' }, ip: '5.5.5.5' });
  r = await jcall('POST', '/api/login', { body: { email: 'x@example.com', password: 'nope-nope-1' }, ip: '5.5.5.5' });
  assert.equal(r.status, 429);
  r = await jcall('POST', '/api/tokens/inspect', { cookie: ADMIN, body: { token: CF_TOKEN }, noCsrf: true });
  assert.equal(r.status, 403, 'بدون هدر x-cc باید رد شود');
  r = await call('POST', '/api/tokens/inspect', { cookie: ADMIN, body: { token: CF_TOKEN }, headers: { origin: 'https://evil.example' } });
  assert.equal(r.status, 403);
  ok('ورود/خروج، قفل پس از ۶ تلاش ناموفق، CSRF و Origin');
}

// ۳) توکن‌ها: بررسی، رمزنگاری در دیتابیس، ماسک در خروجی
{
  let r = await jcall('POST', '/api/tokens/inspect', { cookie: ADMIN, body: { token: 'BADTOKEN' + 'x'.repeat(30) } });
  assert.equal(r.status, 400);
  r = await jcall('POST', '/api/tokens', { cookie: ADMIN, body: { token: CF_TOKEN, label: 'اصلی' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const row = env.DB.raw.prepare('SELECT token_enc, last4 FROM cf_tokens').get();
  assert.ok(!row.token_enc.includes(CF_TOKEN) && row.token_enc.includes('.'), 'توکن باید رمزنگاری‌شده ذخیره شود');
  const list = await jcall('GET', '/api/tokens', { cookie: ADMIN });
  assert.equal(list.data.tokens.length, 1); assert.equal(list.data.tokens[0].last4, 'TTTT');
  assert.ok(!JSON.stringify(list.data).includes(CF_TOKEN));
  globalThis.TOKEN_ID = list.data.tokens[0].id;
  ok('توکن: اعتبارسنجی، رمزنگاری AES-GCM و ماسک در پاسخ');
}

// ۴) استقرار پنل ALIREZA TUNE: D1 + KV + BRAND + cron + مسیر پنل
{
  const r = await stream('POST', '/api/deploy', { cookie: ADMIN, body: { tokenId: TOKEN_ID, name: 'my-panel', source: { id: 'panel' }, settings: { obfuscate: true } } });
  assert.equal(r.result.success, true, JSON.stringify(r.result) + JSON.stringify(r.logs.slice(-3)));
  assert.equal(r.result.url, 'https://my-panel.demo.workers.dev');
  assert.equal(r.result.panelUrl, 'https://my-panel.demo.workers.dev/panel-0123456789abcdef01234567#dashboard');
  assert.ok(r.logs.some(l => /SHA-256/.test(l.text)), 'هش باندل باید راستی‌آزمایی شود');
  assert.ok(r.logs.length > 8, 'لاگ زنده باید چند مرحله داشته باشد');
  const put = calls.find(c => c.method === 'PUT' && /\/workers\/scripts\/my-panel$/.test(c.url));
  const bodyText = Buffer.from(put.body).toString('utf8');
  assert.ok(bodyText.includes('"d1-') && bodyText.includes('"kv-') && bodyText.includes('BRAND'), 'D1 و KV و BRAND باید وصل شود');
  assert.ok(calls.some(c => c.url.endsWith('/schedules')), 'cron باید ثبت شود');
  assert.ok(!JSON.stringify(r).includes(CF_TOKEN), 'توکن نباید در پاسخ بیاید');
  assert.ok(calls.filter(c => c.url.includes('api.cloudflare.com')).every(c => !c.auth || c.auth === 'Bearer ' + CF_TOKEN || c.auth.includes('BADTOKEN')), 'توکن‌ها فقط به api.cloudflare.com فرستاده می‌شوند');
  assert.ok(calls.filter(c => !c.url.includes('api.cloudflare.com')).every(c => !c.auth), 'توکن به هیچ میزبان دیگری نباید برود');
  ok('استقرار پنل: چک‌سام، D1+KV، BRAND، کرون، مسیر رندوم و لاگ زنده');
}

// ۵) استقرار edgetunnel
{
  const r = await stream('POST', '/api/deploy', { cookie: ADMIN, body: { tokenId: TOKEN_ID, name: 'edge-one', source: { id: 'edgetunnel' }, settings: { adminPassword: 'MyAdminPass1' } } });
  assert.equal(r.result.success, true, JSON.stringify(r.result));
  assert.equal(r.result.panelUrl, 'https://edge-one.demo.workers.dev/admin');
  assert.deepEqual(r.result.credentials, [{ label: 'رمز ادمین (ADMIN)', value: 'MyAdminPass1' }]);
  const put = calls.find(c => c.method === 'PUT' && /\/workers\/scripts\/edge-one$/.test(c.url));
  const t = Buffer.from(put.body).toString('utf8');
  assert.ok(t.includes('"ADMIN"') && t.includes('"kv-') && !t.includes('"d1-'));
  ok('استقرار edgetunnel: ADMIN، KV خودکار و مسیر /admin');
}

// ۶) نام تکراری و ورودی نامعتبر
{
  let r = await stream('POST', '/api/deploy', { cookie: ADMIN, body: { tokenId: TOKEN_ID, name: 'my-panel', source: { id: 'panel' } } });
  assert.equal(r.result.success, false); assert.match(r.result.message, /ثبت شده/);
  r = await stream('POST', '/api/deploy', { cookie: ADMIN, body: { tokenId: TOKEN_ID, name: 'Bad Name!', source: { id: 'panel' } } });
  assert.equal(r.result.success, false);
  r = await stream('POST', '/api/deploy', { cookie: ADMIN, body: { tokenId: TOKEN_ID, name: 'x-one', source: { id: 'nope' } } });
  assert.equal(r.result.success, false);
  const r2 = await jcall('POST', '/api/deploy', { cookie: ADMIN, body: { name: 'abc', source: { id: 'panel' } } });
  assert.equal(r2.status, 400);
  ok('نام تکراری، نام نامعتبر، منبع نامعتبر و توکن انتخاب‌نشده رد می‌شود');
}

// ۷) فهرست، بررسی، بروزرسانی با همان D1/KV، حذف با منابع
{
  let l = await jcall('GET', '/api/workers', { cookie: ADMIN });
  assert.equal(l.data.workers.length, 2);
  const panel = l.data.workers.find(w => w.name === 'my-panel');
  assert.equal(panel.hasD1, true); assert.equal(panel.hasKV, true);
  let c = await jcall('POST', '/api/workers/' + panel.id + '/check', { cookie: ADMIN, body: {} });
  assert.equal(c.data.status, 'ok');

  const d1Before = d1Counter, kvBefore = kvCounter;
  const up = await stream('POST', '/api/workers/' + panel.id + '/update', { cookie: ADMIN, body: {} });
  assert.equal(up.result.success, true, JSON.stringify(up.result));
  assert.equal(d1Counter, d1Before, 'در بروزرسانی نباید D1 تازه ساخته شود');
  assert.equal(kvCounter, kvBefore, 'در بروزرسانی نباید KV تازه ساخته شود');

  const edge = l.data.workers.find(w => w.name === 'edge-one');
  const del = await jcall('DELETE', '/api/workers/' + edge.id, { cookie: ADMIN, body: { deleteResources: true } });
  assert.equal(del.data.success, true);
  assert.ok(calls.some(c => c.method === 'DELETE' && /\/workers\/scripts\/edge-one$/.test(c.url)));
  assert.ok(calls.some(c => c.method === 'DELETE' && /\/storage\/kv\/namespaces\/kv-/.test(c.url)), 'KV ساخته‌شده باید حذف شود');
  l = await jcall('GET', '/api/workers', { cookie: ADMIN });
  assert.equal(l.data.workers.length, 1);
  const delTok = await jcall('DELETE', '/api/tokens/' + TOKEN_ID, { cookie: ADMIN, body: {} });
  assert.equal(delTok.status, 409, 'توکنِ دارای ورکر نباید حذف شود');
  ok('مدیریت ورکر: بررسی، بروزرسانی بدون ساخت دوبارهٔ D1/KV، حذف با منابع، محافظت توکن');
}

// ۸) داشبورد و لاگ‌ها
{
  const d = await jcall('GET', '/api/dashboard', { cookie: ADMIN });
  assert.equal(d.data.tokens, 1); assert.equal(d.data.workers.total, 1); assert.ok(d.data.recent.length >= 3);
  const a = await jcall('GET', '/api/activity?kind=deploy', { cookie: ADMIN });
  assert.ok(a.data.activity.length >= 2 && a.data.activity.every(x => x.kind === 'deploy'));
  ok('داشبورد و فیلتر لاگ‌ها');
}

// ۹) کاربران، ثبت‌نام بسته/باز و جداسازی داده‌ها
{
  let r = await jcall('POST', '/api/register', { body: { email: 'user2@example.com', password: PASS } });
  assert.equal(r.status, 403, 'ثبت‌نام باید پیش‌فرض بسته باشد');
  await jcall('POST', '/api/settings', { cookie: ADMIN, body: { registrationOpen: true } });
  r = await jcall('POST', '/api/register', { body: { email: 'user2@example.com', password: PASS } });
  assert.equal(r.status, 200); assert.equal(r.data.user.role, 'user');
  const U2 = cookieOf(r.res);
  assert.equal((await jcall('GET', '/api/users', { cookie: U2 })).status, 403);
  assert.equal((await jcall('GET', '/api/workers', { cookie: U2 })).data.workers.length, 0, 'کاربر دوم ورکر ادمین را نباید ببیند');
  assert.equal((await jcall('GET', '/api/tokens', { cookie: U2 })).data.tokens.length, 0);
  const users = (await jcall('GET', '/api/users', { cookie: ADMIN })).data.users;
  const u2 = users.find(u => u.email === 'user2@example.com');
  await jcall('POST', '/api/users/' + u2.id, { cookie: ADMIN, body: { disabled: true } });
  assert.equal((await jcall('GET', '/api/dashboard', { cookie: U2 })).status, 401, 'نشست کاربر غیرفعال باید بسته شود');
  assert.equal((await jcall('POST', '/api/login', { body: { email: 'user2@example.com', password: PASS } })).status, 401);
  globalThis.U2ID = u2.id;
  ok('ثبت‌نام بسته به‌صورت پیش‌فرض، جداسازی داده‌ها، غیرفعال‌سازی کاربر');
}

// ۱۰) بکاپ و بازیابی
{
  const plain = await (await call('GET', '/api/backup', { cookie: ADMIN })).json();
  assert.equal(plain.tokens[0].token, null, 'پیش‌فرض بکاپ بدون توکن است');
  const full = await (await call('GET', '/api/backup?tokens=1', { cookie: ADMIN })).json();
  assert.equal(full.tokens[0].token, CF_TOKEN);
  await jcall('POST', '/api/users/' + U2ID, { cookie: ADMIN, body: { disabled: false } });
  const login2 = await jcall('POST', '/api/login', { body: { email: 'user2@example.com', password: PASS } });
  const U2 = cookieOf(login2.res);
  const rs = await jcall('POST', '/api/restore', { cookie: U2, body: { data: full } });
  assert.equal(rs.data.tokensAdded, 1); assert.equal(rs.data.workersAdded, 1);
  assert.equal((await jcall('GET', '/api/workers', { cookie: U2 })).data.workers.length, 1);
  assert.equal((await jcall('POST', '/api/restore', { cookie: U2, body: { data: { x: 1 } } })).status, 400);
  ok('بکاپ (با/بدون توکن) و بازیابی برای کاربر دیگر');
}

// ۱۱) رمز، صفحهٔ اصلی و CSP
{
  const ch = await jcall('POST', '/api/password', { cookie: ADMIN, body: { oldPassword: 'bad', newPassword: 'NewPassw0rd99' } });
  assert.equal(ch.status, 400);
  const ch2 = await jcall('POST', '/api/password', { cookie: ADMIN, body: { oldPassword: PASS, newPassword: 'NewPassw0rd99' } });
  assert.equal(ch2.status, 200);
  assert.equal((await jcall('POST', '/api/login', { body: { email: 'admin@example.com', password: 'NewPassw0rd99' } })).status, 200);
  const page = await call('GET', '/');
  const html = await page.text();
  assert.match(page.headers.get('content-security-policy'), /script-src 'nonce-/);
  assert.ok(html.includes('CONTROL CENTER'));
  const js = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1];
  new Function(js);
  assert.equal((await call('GET', '/api/nope', { cookie: ADMIN })).status, 404);
  ok('تغییر رمز، صفحهٔ اصلی با CSP و اسکریپت معتبر');
}

await Promise.allSettled(pending);
console.log('\n🎉 ' + passed + ' تست کنترل سنتر موفق بود');
