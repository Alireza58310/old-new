// ============================================================================
// ALIREZA TUNE — ورکر راه‌انداز (Bootstrap)  ·  تک‌فایل
//
// کار این ورکر: «کنترل سنتر» (پنل اصلی) و «استقراردهنده» را با API کلادفلر روی حساب خودت
// مستقر یا بروزرسانی کند؛ با نام تصادفی، و D1 و KV لازم را هم خودش می‌سازد و وصل می‌کند.
//
// ۱) همین فایل را یک‌بار روی Workers مستقر کن (داشبورد → Create Worker → Edit code → Paste → Deploy).
// ۲) آدرس ورکر را باز کن، توکن API کلادفلر را بده و «نصب کنترل سنتر» را بزن
//    (یا همین کار را با یک درخواست API انجام بده: POST /api/control-center).
// ۳) آدرس کامل پنل (با مسیر رندوم panel-…) در پایان نمایش داده می‌شود.
//
// بدون سکرت و بدون دیتابیس: توکن فقط در هدر x-cf-token همان درخواست می‌آید و ذخیره نمی‌شود.
// باندل از گیت‌هاب (چند آینه) خوانده و پیش از آپلود با هش SHA-256 مانیفست تطبیق داده می‌شود.
// ============================================================================

const API = 'https://api.cloudflare.com/client/v4';
const VERSION = '1.1.0';

// منبع پیش‌فرض باندل؛ از روی UI (بخش پیشرفته) قابل تغییر است
const DEFAULT_REPO = 'Alireza58310/old-new';
const DEFAULT_BRANCH = 'main';
const BUNDLE_DIR = 'alis-tune/dist';
const DEFAULT_NAME = 'alis-deployer';
const NAME_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const COMPAT_DATE = '2024-11-06';
const MAX_BUNDLE_BYTES = 8 * 1024 * 1024;

const ACCOUNT_RE = /^[a-f0-9]{32}$/i;
const TOKEN_RE = /^[A-Za-z0-9_\-]{20,200}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,53}$/;
const REPO_RE = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;
const BRANCH_RE = /^[\w./-]{1,100}$/;

class HttpError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

// ── پاسخ‌ها ────────────────────────────────────────────────────────────────
const BASE_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer'
};
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...BASE_HEADERS }
});
const fail = (message, status = 400, extra = {}) => json({ success: false, message, ...extra }, status);

// ── محدودیت نرخ در حافظهٔ ایزوله ─────────────────────────────────────────
const hits = new Map();
function allow(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter(t => now - t < 10 * 60 * 1000);
  if (list.length >= 40) { hits.set(ip, list); return false; }
  list.push(now); hits.set(ip, list);
  if (hits.size > 2000) hits.clear();
  return true;
}

// ── Cloudflare API ─────────────────────────────────────────────────────────
async function cf(token, path, init = {}) {
  const res = await fetch(API + path, {
    ...init,
    headers: { Authorization: 'Bearer ' + token, ...(init.headers || {}) }
  });
  const raw = await res.text();
  let data = null;
  try { data = raw ? JSON.parse(raw) : null; } catch (_e) { data = null; }
  if (!res.ok || (data && data.success === false)) {
    const first = (data && data.errors && data.errors[0]) || {};
    const msg = first.code === 10000 ? 'توکن API نامعتبر است یا اجازهٔ لازم را ندارد'
      : (first.message || 'خطای کلادفلر (HTTP ' + res.status + ')');
    const err = new HttpError(msg, res.status === 401 || res.status === 403 ? res.status : 400);
    err.cfStatus = res.status;
    throw err;
  }
  return data;
}

// ── دریافت باندل از آینه‌های گیت‌هاب ───────────────────────────────────────
function mirrors(repo, branch, file) {
  const bust = '?cb=' + Date.now();
  return [
    `https://raw.githubusercontent.com/${repo}/${branch}/${BUNDLE_DIR}/${file}${bust}`,
    `https://cdn.jsdelivr.net/gh/${repo}@${branch}/${BUNDLE_DIR}/${file}`,
    `https://raw.githack.com/${repo}/${branch}/${BUNDLE_DIR}/${file}${bust}`
  ];
}

async function fetchBytes(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(url, { signal: controller.signal, redirect: 'follow', headers: { 'User-Agent': 'alireza-tune-bootstrap/' + VERSION } });
    if (!res.ok) return null;
    const bytes = new Uint8Array(await res.arrayBuffer());
    return bytes.length && bytes.length <= MAX_BUNDLE_BYTES ? bytes : null;
  } catch (_e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function sha256Hex(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, b => b.toString(16).padStart(2, '0')).join('');
}

// مانیفست را می‌گیرد، سپس از اولین آینه‌ای که هش فایلش با مانیفست می‌خواند، فایل را برمی‌دارد
async function loadBundle(repo, branch, log, { manifestFile = 'deployer.json', expectFile = 'deployer.js', label = 'استقراردهنده' } = {}) {
  let manifest = null;
  for (const url of mirrors(repo, branch, manifestFile)) {
    const bytes = await fetchBytes(url);
    if (!bytes) continue;
    try {
      const parsed = JSON.parse(new TextDecoder().decode(bytes));
      if (parsed && /^[a-f0-9]{64}$/.test(parsed.sha256 || '') && parsed.file === expectFile) { manifest = parsed; break; }
    } catch (_e) { /* آینهٔ بعدی */ }
  }
  if (!manifest) throw new HttpError('مانیفست ' + label + ' (' + manifestFile + ') از گیت‌هاب خوانده نشد؛ مخزن، برنچ و پوشهٔ ' + BUNDLE_DIR + ' را بررسی کن', 502);
  log('ok', label + ': نسخهٔ ' + (manifest.version || '؟') + ' · ' + Math.round((manifest.bytes || 0) / 1024) + ' KB');

  for (const url of mirrors(repo, branch, manifest.file)) {
    const bytes = await fetchBytes(url);
    if (!bytes) continue;
    if ((await sha256Hex(bytes)) !== manifest.sha256) { log('warn', 'یک آینه نسخهٔ قدیمی/ناهم‌خوان داشت؛ آینهٔ بعدی'); continue; }
    if (!/export\s*(default|\{)/.test(new TextDecoder().decode(bytes))) {
      throw new HttpError('فایل ' + label + ' شبیه ورکر ماژولی نیست', 502);
    }
    log('ok', 'هش SHA-256 ' + label + ' با مانیفست یکی است');
    return { bytes, manifest };
  }
  throw new HttpError('فایل ' + label + ' با هش مانیفست نخواند (احتمالاً کش گیت‌هاب)؛ چند دقیقه بعد دوباره تلاش کن', 502);
}

// ── آپلود و فعال‌سازی ──────────────────────────────────────────────────────
async function uploadScript(token, accountId, name, bytes, { compat = COMPAT_DATE, bindings = [] } = {}) {
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify({
    main_module: 'deployer.js',
    compatibility_date: compat,
    bindings,
    keep_bindings: ['secret_text']
  })], { type: 'application/json' }));
  form.append('deployer.js', new Blob([bytes], { type: 'application/javascript+module' }), 'deployer.js');
  await cf(token, `/accounts/${accountId}/workers/scripts/${encodeURIComponent(name)}`, { method: 'PUT', body: form });
}

async function putSchedules(token, accountId, name, crons = []) {
  const list = crons.map(c => String(c || '').trim()).filter(Boolean).slice(0, 5);
  if (!list.length) return 0;
  await cf(token, `/accounts/${accountId}/workers/scripts/${encodeURIComponent(name)}/schedules`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(list.map(cron => ({ cron })))
  });
  return list.length;
}

async function listScriptNames(token, accountId) {
  try {
    const data = await cf(token, `/accounts/${accountId}/workers/scripts`);
    return new Set((data.result || []).map(x => x.id));
  } catch (_e) { return new Set(); }
}

function randomName(prefix = 'studio') {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return prefix + '-' + Array.from(bytes, b => NAME_ALPHABET[b % NAME_ALPHABET.length]).join('');
}

function uniqueRandomName(existing, prefix) {
  for (let i = 0; i < 8; i++) {
    const n = randomName(prefix);
    if (!existing.has(n)) return n;
  }
  return randomName(prefix);
}

// D1 / KV: اگر با همین نام وجود داشت دوباره استفاده می‌شود، وگرنه ساخته می‌شود
async function ensureD1(token, accountId, dbName) {
  const found = await cf(token, `/accounts/${accountId}/d1/database?name=${encodeURIComponent(dbName)}`).catch(() => null);
  const hit = found && Array.isArray(found.result) ? found.result.find(d => d.name === dbName) : null;
  if (hit && hit.uuid) return { id: hit.uuid, created: false };
  const made = await cf(token, `/accounts/${accountId}/d1/database`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: dbName })
  });
  const id = made.result && (made.result.uuid || made.result.id);
  if (!id) throw new HttpError('ساخت دیتابیس D1 ناموفق بود');
  return { id, created: true };
}

async function ensureKv(token, accountId, title) {
  const list = await cf(token, `/accounts/${accountId}/storage/kv/namespaces?per_page=100`).catch(() => null);
  const hit = list && Array.isArray(list.result) ? list.result.find(k => k.title === title) : null;
  if (hit && hit.id) return { id: hit.id, created: false };
  const made = await cf(token, `/accounts/${accountId}/storage/kv/namespaces`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title })
  });
  const id = made.result && made.result.id;
  if (!id) throw new HttpError('ساخت KV ناموفق بود');
  return { id, created: true };
}

async function enableWorkersDev(token, accountId, name) {
  await cf(token, `/accounts/${accountId}/workers/scripts/${encodeURIComponent(name)}/subdomain`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true, previews_enabled: false })
  });
}

async function getSubdomain(token, accountId) {
  try {
    const data = await cf(token, `/accounts/${accountId}/workers/subdomain`);
    return (data && data.result && data.result.subdomain) || '';
  } catch (_e) { return ''; }
}

async function healthCheck(url, sleep) {
  let last = 0;
  for (let i = 0; i < 5; i++) {
    if (i) await sleep(4000);
    try {
      const res = await fetch(url + '/health', { headers: { 'User-Agent': 'alireza-tune-bootstrap/' + VERSION } });
      last = res.status;
      const text = (await res.text()).slice(0, 2000);
      if (/error\s*(code)?\s*[:#]?\s*1101/i.test(text)) return { ok: false, status: 1101 };
      if (res.status === 200 && /alireza-tune-deployer/.test(text)) return { ok: true, status: 200 };
    } catch (_e) { last = 0; }
  }
  return { ok: false, status: last };
}

async function handleInstall(request, body, sleep) {
  const steps = [];
  const log = (level, text) => steps.push({ level, text });
  try {
    const token = readToken(request);
    if (!token) throw new HttpError('توکن API کلادفلر را وارد کن', 401);
    const accountId = String(body.accountId || '').trim();
    if (!ACCOUNT_RE.test(accountId)) throw new HttpError('حساب کلادفلر را انتخاب کن');
    const name = String(body.name || DEFAULT_NAME).trim().toLowerCase();
    if (!SLUG_RE.test(name)) throw new HttpError('نام ورکر فقط a-z، 0-9 و - باشد و با حرف یا رقم شروع شود');
    const repo = String(body.repo || DEFAULT_REPO).trim();
    const branch = String(body.branch || DEFAULT_BRANCH).trim();
    if (!REPO_RE.test(repo) || !BRANCH_RE.test(branch) || branch.includes('..')) throw new HttpError('مخزن یا برنچ معتبر نیست');

    log('step', 'دریافت استقراردهندهٔ اصلی از ' + repo + '@' + branch + '…');
    const { bytes, manifest } = await loadBundle(repo, branch, log);

    log('step', 'آپلود روی حساب با نام «' + name + '»…');
    await uploadScript(token, accountId, name, bytes);
    log('ok', 'ورکر آپلود شد');

    await enableWorkersDev(token, accountId, name);
    const subdomain = await getSubdomain(token, accountId);
    if (!subdomain) {
      log('warn', 'برای حساب هنوز زیردامنهٔ workers.dev ساخته نشده؛ یک‌بار در داشبورد (Workers & Pages) بساز و دوباره نصب کن');
    }
    const url = 'https://' + name + (subdomain ? '.' + subdomain : '') + '.workers.dev';
    log('ok', 'آدرس workers.dev فعال شد');

    log('step', 'انتظار برای انتشار و تست سلامت…');
    let health = subdomain ? await healthCheck(url, sleep) : { ok: false, status: 0 };
    if (!health.ok && health.status === 1101) {
      log('warn', 'پاسخ ۱۱۰۱ دیده شد؛ حذف و آپلود مجدد');
      try { await cf(token, `/accounts/${accountId}/workers/scripts/${encodeURIComponent(name)}`, { method: 'DELETE' }); } catch (_e) { /* ادامه */ }
      await uploadScript(token, accountId, name, bytes);
      await enableWorkersDev(token, accountId, name);
      health = await healthCheck(url, sleep);
    }
    if (health.ok) log('ok', 'استقراردهنده پاسخ می‌دهد (HTTP 200)');
    else log('warn', 'هنوز پاسخ سالم نگرفتیم؛ ممکن است تا یک دقیقه طول بکشد');

    return json({
      success: true,
      ready: health.ok,
      message: health.ok ? 'استقراردهندهٔ اصلی نصب شد و کار می‌کند' : 'نصب انجام شد؛ آدرس تا چند لحظه دیگر باز می‌شود',
      url,
      version: manifest.version || '',
      steps
    });
  } catch (err) {
    const message = err instanceof HttpError ? err.message : 'خطای غیرمنتظره: ' + String((err && err.message) || err).slice(0, 200);
    log('err', message);
    return json({ success: false, message, steps }, err instanceof HttpError ? err.status : 500);
  }
}

// ── کنترل سنتر: پنل اصلی + D1 + KV + نام تصادفی ──────────────────────────
async function pickAccount(token, wanted) {
  if (wanted) {
    if (!ACCOUNT_RE.test(wanted)) throw new HttpError('شناسهٔ حساب معتبر نیست');
    return wanted;
  }
  const data = await cf(token, '/accounts?per_page=50');
  const list = data.result || [];
  if (list.length === 1) return list[0].id;
  if (!list.length) throw new HttpError('توکن به هیچ حسابی دسترسی ندارد', 403);
  throw new HttpError('توکن به چند حساب دسترسی دارد؛ accountId را مشخص کن (GET /api/accounts)');
}

async function waitAlive(url, sleep, tries = 5) {
  let last = 0;
  for (let i = 0; i < tries; i++) {
    if (i) await sleep(4000);
    try {
      const res = await fetch(url + '/', { headers: { 'User-Agent': 'alireza-tune-bootstrap/' + VERSION } });
      last = res.status;
      const text = (await res.text()).slice(0, 2000);
      if (/error\s*(code)?\s*[:#]?\s*1101/i.test(text)) return { ok: false, status: 1101 };
      if (res.status < 500) return { ok: true, status: res.status };
    } catch (_e) { last = 0; }
  }
  return { ok: false, status: last };
}

// مسیر رندوم پنل (panel-…) را خود پنل در اولین درخواست می‌سازد و در D1 (system_config) نگه می‌دارد
async function readAdminPath(token, accountId, dbId, sleep) {
  for (let i = 0; i < 4; i++) {
    if (i) await sleep(3000);
    try {
      const data = await cf(token, `/accounts/${accountId}/d1/database/${dbId}/query`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sql: "SELECT value FROM system_config WHERE key = 'admin_path'" })
      });
      const row = data.result && data.result[0] && data.result[0].results && data.result[0].results[0];
      const value = row && String(row.value || '').trim();
      if (value && /^[\w-]{8,80}$/.test(value)) return value;
    } catch (_e) { /* پنل هنوز جدول را نساخته؛ دوباره */ }
  }
  return '';
}

async function handleControlCenter(request, body, sleep) {
  const steps = [];
  const log = (level, text) => steps.push({ level, text });
  try {
    const token = readToken(request);
    if (!token) throw new HttpError('توکن API کلادفلر را وارد کن', 401);
    const accountId = await pickAccount(token, String(body.accountId || '').trim());
    const repo = String(body.repo || DEFAULT_REPO).trim();
    const branch = String(body.branch || DEFAULT_BRANCH).trim();
    if (!REPO_RE.test(repo) || !BRANCH_RE.test(branch) || branch.includes('..')) throw new HttpError('مخزن یا برنچ معتبر نیست');
    const withDeployer = body.withDeployer !== false;

    const existing = await listScriptNames(token, accountId);
    let name = String(body.name || '').trim().toLowerCase();
    const useRandom = body.random === true || !name;
    if (useRandom) name = uniqueRandomName(existing, 'studio');
    if (!SLUG_RE.test(name)) throw new HttpError('نام ورکر فقط a-z، 0-9 و - باشد و با حرف یا رقم شروع شود');
    const isUpdate = existing.has(name);
    log('step', (isUpdate ? 'بروزرسانی' : 'نصب') + ' کنترل سنتر با نام «' + name + '»');

    log('step', 'دریافت کنترل سنتر از ' + repo + '@' + branch + '…');
    const cc = await loadBundle(repo, branch, log, { manifestFile: 'control-center.json', expectFile: 'control-center.js', label: 'کنترل سنتر' });
    const spec = cc.manifest;

    const bindings = [];
    const made = {};
    for (const b of Array.isArray(spec.bindings) ? spec.bindings : []) {
      if (!/^[A-Z][A-Z0-9_]{0,31}$/.test(b.name || '')) continue;
      if (b.type === 'd1') {
        const r = await ensureD1(token, accountId, name + '-' + (b.suffix || 'db'));
        bindings.push({ type: 'd1', name: b.name, id: r.id });
        made.d1 = r.id;
        log('ok', 'D1 ' + (r.created ? 'ساخته شد' : 'پیدا شد') + ' و به «' + b.name + '» وصل شد');
      } else if (b.type === 'kv_namespace') {
        const r = await ensureKv(token, accountId, name + '-' + (b.suffix || 'kv'));
        bindings.push({ type: 'kv_namespace', name: b.name, namespace_id: r.id });
        made.kv = r.id;
        log('ok', 'KV ' + (r.created ? 'ساخته شد' : 'پیدا شد') + ' و به «' + b.name + '» وصل شد');
      }
    }
    for (const [k, v] of Object.entries(spec.vars || {})) {
      if (/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k)) bindings.push({ type: 'plain_text', name: k, text: String(v).slice(0, 1000) });
    }

    log('step', 'آپلود کنترل سنتر…');
    await uploadScript(token, accountId, name, cc.bytes, { compat: spec.compatibilityDate || COMPAT_DATE, bindings });
    await enableWorkersDev(token, accountId, name);
    if (Array.isArray(spec.crons) && spec.crons.length) {
      try { log('ok', 'کرون‌تریگر ثبت شد (' + (await putSchedules(token, accountId, name, spec.crons)) + ')'); }
      catch (e) { log('warn', 'ثبت کرون ناموفق بود: ' + (e.message || 'خطا')); }
    }
    const subdomain = await getSubdomain(token, accountId);
    if (!subdomain) log('warn', 'زیردامنهٔ workers.dev برای حساب ساخته نشده؛ یک‌بار در داشبورد (Workers & Pages) بساز و دوباره اجرا کن');
    const url = 'https://' + name + (subdomain ? '.' + subdomain : '') + '.workers.dev';

    log('step', 'راه‌اندازی اولیهٔ پنل…');
    let alive = subdomain ? await waitAlive(url, sleep) : { ok: false, status: 0 };
    if (!alive.ok && alive.status === 1101) {
      log('warn', 'پاسخ ۱۱۰۱ دیده شد؛ حذف و آپلود مجدد (D1 و KV دست‌نخورده می‌مانند)');
      try { await cf(token, `/accounts/${accountId}/workers/scripts/${encodeURIComponent(name)}`, { method: 'DELETE' }); } catch (_e) { /* ادامه */ }
      await uploadScript(token, accountId, name, cc.bytes, { compat: spec.compatibilityDate || COMPAT_DATE, bindings });
      await enableWorkersDev(token, accountId, name);
      if (Array.isArray(spec.crons) && spec.crons.length) { try { await putSchedules(token, accountId, name, spec.crons); } catch (_e) { /* هشدار بالا کافی است */ } }
      alive = await waitAlive(url, sleep);
    }
    if (alive.ok) log('ok', 'کنترل سنتر بالا آمد'); else log('warn', 'هنوز پاسخ نگرفتیم؛ ممکن است تا یک دقیقه طول بکشد');

    let adminPath = '';
    if (made.d1 && alive.ok) {
      adminPath = await readAdminPath(token, accountId, made.d1, sleep);
      if (adminPath) log('ok', 'مسیر رندوم پنل ساخته شد'); else log('warn', 'مسیر پنل هنوز ساخته نشده؛ آدرس را یک‌بار باز کن و از D1 (جدول system_config، کلید admin_path) بخوان');
    }
    const panelUrl = adminPath ? url + '/' + adminPath + '#dashboard' : '';

    let deployer = null;
    if (withDeployer) {
      try {
        const dName = uniqueRandomName(new Set([...existing, name]), 'app');
        log('step', 'نصب استقراردهنده با نام «' + dName + '»…');
        const dp = await loadBundle(repo, branch, log);
        await uploadScript(token, accountId, dName, dp.bytes);
        await enableWorkersDev(token, accountId, dName);
        deployer = { name: dName, url: 'https://' + dName + (subdomain ? '.' + subdomain : '') + '.workers.dev' };
        log('ok', 'استقراردهنده نصب شد');
      } catch (e) {
        log('warn', 'نصب استقراردهنده ناموفق بود (کنترل سنتر سالم است): ' + (e.message || 'خطا'));
      }
    }

    return json({
      success: true,
      ready: alive.ok,
      message: panelUrl ? 'کنترل سنتر نصب شد؛ آدرس پنل را ذخیره کن' : 'کنترل سنتر نصب شد',
      controlCenter: { name, url, panelUrl, version: spec.version || '', d1: !!made.d1, kv: !!made.kv },
      deployer,
      steps
    });
  } catch (err) {
    const message = err instanceof HttpError ? err.message : 'خطای غیرمنتظره: ' + String((err && err.message) || err).slice(0, 200);
    log('err', message);
    return json({ success: false, message, steps }, err instanceof HttpError ? err.status : 500);
  }
}

function readToken(request) {
  let raw = String(request.headers.get('x-cf-token') || '').trim();
  if (!raw) {
    const m = String(request.headers.get('authorization') || '').match(/^Bearer\s+(\S+)$/i);
    if (m) raw = m[1];
  }
  if (raw && !TOKEN_RE.test(raw)) throw new HttpError('توکن API معتبر نیست', 401);
  return raw;
}

// ── رابط کاربری ────────────────────────────────────────────────────────────
function renderPage(nonce) {
  return `<!doctype html>
<html lang="fa" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>ALIREZA TUNE · راه‌انداز</title>
<style nonce="${nonce}">
:root{--bg:#0a1210;--card:#101c19;--line:#1f3631;--tx:#e6f4f1;--mut:#8fb3ac;--ac:#63e6d4;--ac2:#b5ff4d;--err:#ff6b6b;--warn:#ffcf5c}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--tx);font:15px/1.8 Tahoma,Vazirmatn,system-ui,sans-serif;padding:18px}
main{max-width:560px;margin:0 auto}h1{font-size:20px;margin:6px 0 4px;color:var(--ac)}p.sub{color:var(--mut);margin:0 0 16px;font-size:13px}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:16px;margin-bottom:14px}
label{display:block;font-size:13px;color:var(--mut);margin:10px 0 4px}
label.chk{display:flex;gap:8px;align-items:center;color:var(--tx)}label.chk input{width:auto}
input,select{width:100%;background:#0b1513;border:1px solid var(--line);color:var(--tx);border-radius:10px;padding:11px;font:inherit;direction:ltr;text-align:left}
button{background:linear-gradient(90deg,var(--ac),var(--ac2));color:#06201b;border:0;border-radius:10px;padding:12px 16px;font:inherit;font-weight:700;cursor:pointer;width:100%;margin-top:14px}
button.ghost{background:transparent;color:var(--ac);border:1px solid var(--line);margin-top:8px}button:disabled{opacity:.5;cursor:default}
a.tok{color:var(--ac);font-size:12px}details{margin-top:10px}summary{cursor:pointer;color:var(--mut);font-size:13px}
#log{font:12.5px/1.9 ui-monospace,monospace;direction:rtl;white-space:pre-wrap;max-height:260px;overflow:auto}
.ok{color:var(--ac2)}.err{color:var(--err)}.warn{color:var(--warn)}.step{color:var(--ac)}
#res a{color:var(--ac2);word-break:break-all;direction:ltr;display:inline-block}
</style></head><body><main>
<h1>ALIREZA TUNE · راه‌انداز</h1>
<p class="sub">کنترل سنتر (پنل اصلی) را با D1، KV و نام تصادفی روی حساب کلادفلر خودت نصب یا بروزرسانی می‌کند؛ استقراردهنده هم اختیاری است.</p>
<div class="card">
<label for="token">توکن API کلادفلر</label>
<input id="token" type="password" autocomplete="off" placeholder="Cloudflare API Token">
<a class="tok" href="https://dash.cloudflare.com/profile/api-tokens" target="_blank" rel="noopener noreferrer">ساخت توکن: Workers Scripts: Edit · D1: Edit · Workers KV Storage: Edit · Account Settings: Read</a>
<button id="load" type="button">دریافت حساب‌ها</button>
<label for="account">حساب</label><select id="account" disabled><option value="">— ابتدا حساب‌ها را بگیر —</option></select>
<label class="chk"><input id="random" type="checkbox" checked> نام تصادفی برای کنترل سنتر (مثل studio-k3x9qa)</label>
<label for="name">نام دلخواه (فقط وقتی تصادفی خاموش است)</label><input id="name" placeholder="my-control-center" maxlength="54" disabled>
<label class="chk"><input id="withdep" type="checkbox" checked> استقراردهنده را هم نصب کن (برای مستقر کردن پروژه‌های دیگر)</label>
<details><summary>پیشرفته: منبع باندل</summary>
<label for="repo">مخزن (کاربر/نام)</label><input id="repo" value="${DEFAULT_REPO}">
<label for="branch">برنچ</label><input id="branch" value="${DEFAULT_BRANCH}"></details>
<button id="cc" type="button" disabled>نصب کنترل سنتر (D1 + KV خودکار)</button>
<button id="curl" type="button" class="ghost">کپی دستور API (curl) با نام تصادفی</button>
<button id="go" type="button" class="ghost" disabled>فقط نصب استقراردهنده</button>
</div>
<div class="card" id="logCard" hidden><div id="log"></div><div id="res"></div></div>
<p class="sub">توکن فقط در حافظهٔ همین تب می‌ماند و ذخیره نمی‌شود. نسخهٔ راه‌انداز ${VERSION}</p>
</main>
<script nonce="${nonce}">
(function(){
var $=function(i){return document.getElementById(i)};
var token=function(){return $('token').value.trim()};
function line(level,text){var d=document.createElement('div');d.className=level;d.textContent=({ok:'✓ ',err:'✗ ',warn:'! ',step:'… '}[level]||'')+text;$('log').appendChild(d);$('log').scrollTop=1e9}
function link(label,url){var w=document.createElement('div');w.textContent=label+' ';var a=document.createElement('a');a.href=url;a.target='_blank';a.rel='noopener noreferrer';a.textContent=url;w.appendChild(a);$('res').appendChild(w)}
function reset(){$('log').innerHTML='';$('res').innerHTML='';$('logCard').hidden=false}
$('random').onchange=function(){$('name').disabled=$('random').checked};
$('load').onclick=async function(){
  if(!token())return alert('توکن را وارد کن');
  $('load').disabled=true;
  try{
    var r=await fetch('/api/accounts',{headers:{'x-cf-token':token()}});var j=await r.json();
    if(!j.success)throw new Error(j.message||'خطا');
    var s=$('account');s.innerHTML='';
    j.accounts.forEach(function(a){var o=document.createElement('option');o.value=a.id;o.textContent=a.name;s.appendChild(o)});
    s.disabled=false;$('go').disabled=$('cc').disabled=!j.accounts.length;
  }catch(e){alert(e.message)}finally{$('load').disabled=false}
};
async function run(path,payload,btn){
  btn.disabled=true;reset();line('step','در حال نصب…');
  try{
    var r=await fetch(path,{method:'POST',headers:{'content-type':'application/json','x-cf-token':token()},body:JSON.stringify(payload)});
    var j=await r.json();
    (j.steps||[]).forEach(function(s){line(s.level,s.text)});
    if(!j.success){line('err',j.message||'نصب ناموفق بود');return}
    line('ok',j.message);
    if(j.controlCenter){
      if(j.controlCenter.panelUrl)link('پنل (ذخیره‌اش کن):',j.controlCenter.panelUrl);else link('کنترل سنتر:',j.controlCenter.url);
      if(j.deployer)link('استقراردهنده:',j.deployer.url);
    }else if(j.url)link('استقراردهنده:',j.url);
  }catch(e){line('err',e.message)}finally{btn.disabled=false}
}
$('cc').onclick=function(){
  run('/api/control-center',{accountId:$('account').value,random:$('random').checked,name:$('name').value,withDeployer:$('withdep').checked,repo:$('repo').value,branch:$('branch').value},$('cc'));
};
$('go').onclick=function(){
  run('/api/install',{accountId:$('account').value,name:$('name').value||undefined,repo:$('repo').value,branch:$('branch').value},$('go'));
};
$('curl').onclick=async function(){
  var q=String.fromCharCode(39),dq=String.fromCharCode(34),nl=String.fromCharCode(32,92,10,32,32);
  var cmd='curl -X POST '+q+location.origin+'/api/control-center'+q+nl+'-H '+dq+'Authorization: Bearer $CF_API_TOKEN'+dq+nl+'-H '+q+'content-type: application/json'+q+nl+'-d '+q+JSON.stringify({random:true,withDeployer:$('withdep').checked})+q;
  try{await navigator.clipboard.writeText(cmd);alert('دستور کپی شد. متغیر CF_API_TOKEN را با توکن خودت مقدار بده.')}catch(e){prompt('این دستور را کپی کن:',cmd)}
};
})();
</script></body></html>`;
}

// ── ورودی ورکر ─────────────────────────────────────────────────────────────
export default {
  async fetch(request, _env, _ctx, options = {}) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const sleep = options.sleep || (ms => new Promise(r => setTimeout(r, ms)));

    if (request.method === 'GET' && path === '/') {
      const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
      return new Response(renderPage(nonce), {
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
          'X-Frame-Options': 'DENY',
          ...BASE_HEADERS
        }
      });
    }
    if (request.method === 'GET' && path === '/health') {
      return json({ success: true, ok: true, name: 'alireza-tune-bootstrap', version: VERSION });
    }
    if (request.method === 'GET' && path === '/api/accounts') {
      try {
        const token = readToken(request);
        if (!token) return fail('توکن API کلادفلر را وارد کن', 401);
        const data = await cf(token, '/accounts?per_page=50');
        return json({ success: true, accounts: (data.result || []).map(a => ({ id: a.id, name: a.name })) });
      } catch (err) {
        return fail(err.message || 'دریافت حساب‌ها ناموفق بود', err.status || 400);
      }
    }
    if (request.method === 'GET' && path === '/api/random-name') {
      return json({ success: true, name: randomName('studio') });
    }
    if (request.method === 'POST' && path === '/api/control-center') {
      const origin = request.headers.get('origin');
      if (origin && origin !== url.origin) return fail('منبع درخواست مجاز نیست', 403);
      if (!allow(request.headers.get('cf-connecting-ip') || 'unknown')) return fail('درخواست زیاد است؛ چند دقیقه بعد تلاش کن', 429);
      let body;
      try { body = await request.json(); } catch (_e) { body = {}; }
      return handleControlCenter(request, body || {}, sleep);
    }
    if (request.method === 'POST' && path === '/api/install') {
      const origin = request.headers.get('origin');
      if (origin && origin !== url.origin) return fail('منبع درخواست مجاز نیست', 403);
      if (!allow(request.headers.get('cf-connecting-ip') || 'unknown')) return fail('درخواست زیاد است؛ چند دقیقه بعد تلاش کن', 429);
      let body;
      try { body = await request.json(); } catch (_e) { return fail('بدنهٔ درخواست JSON معتبر نیست'); }
      return handleInstall(request, body || {}, sleep);
    }
    return fail('مسیر پیدا نشد', 404);
  }
};
