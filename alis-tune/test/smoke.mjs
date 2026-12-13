// تست دودی ALIREZA TUNE Deployer با Cloudflare ساختگی (بدون شبکه).
// اجرا:  npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectProject, parseWranglerToml } from '../src/detect.js';
import { readZip, stripTopFolder } from '../src/zip.js';
const entry = process.env.DEPLOYER_ENTRY || '../src/index.js';
const { default: worker } = await import(entry);

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ACCOUNT = 'a'.repeat(32);
const TOKEN = 'T'.repeat(40);
const enc = new TextEncoder();

// ── ساخت ZIP ساده (بدون فشرده‌سازی) برای تست ──────────────────────────────
function makeZip(entries) {
  const chunks = []; const central = []; let offset = 0;
  const u16 = n => { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, n, true); return b; };
  const u32 = n => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n >>> 0, true); return b; };
  const cat = (...p) => { const o = new Uint8Array(p.reduce((s, x) => s + x.length, 0)); let i = 0; for (const x of p) { o.set(x, i); i += x.length; } return o; };
  for (const [name, data] of entries) {
    const nb = enc.encode(name); const d = typeof data === 'string' ? enc.encode(data) : data;
    const local = cat(u32(0x04034b50), u16(20), u16(0), u16(0), u16(0), u16(0), u32(0), u32(d.length), u32(d.length), u16(nb.length), u16(0), nb, d);
    central.push(cat(u32(0x02014b50), u16(20), u16(20), u16(0), u16(0), u16(0), u16(0), u32(0), u32(d.length), u32(d.length), u16(nb.length), u16(0), u16(0), u16(0), u16(0), u32(0), u32(offset), nb));
    chunks.push(local); offset += local.length;
  }
  const cd = cat(...central);
  const eocd = cat(u32(0x06054b50), u16(0), u16(0), u16(entries.length), u16(entries.length), u32(cd.length), u32(offset), u16(0));
  return cat(...chunks, cd, eocd);
}
const b64 = bytes => Buffer.from(bytes).toString('base64');

// ── Cloudflare ساختگی ────────────────────────────────────────────────────
function installMock() {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url); const method = init.method || 'GET';
    calls.push({ url: u, method, body: init.body });
    const ok = result => new Response(JSON.stringify({ success: true, result }), { status: 200 });
    if (u.endsWith('.workers.dev') || u.endsWith('.workers.dev/')) return new Response('ok', { status: 200 });
    if (/\/workers\/scripts\/[^/]+$/.test(u) && method === 'GET') return new Response(JSON.stringify({ success: false, errors: [{ code: 10007, message: 'not found' }] }), { status: 404 });
    if (/\/workers\/scripts\/[^/]+$/.test(u) && method === 'PUT') return ok({ id: 'x' });
    if (u.endsWith('/subdomain') && method === 'POST') return ok({ enabled: true });
    if (u.endsWith('/workers/subdomain')) return ok({ subdomain: 'demo' });
    if (u.endsWith('/schedules')) return ok({ schedules: [] });
    if (u.endsWith('/d1/database') && method === 'POST') return ok({ uuid: 'd1-uuid-1234' });
    if (u.includes('/d1/database/') && u.endsWith('/query')) return ok([{ success: true }]);
    return new Response(JSON.stringify({ success: false, errors: [{ code: 1, message: 'unmocked ' + u }] }), { status: 500 });
  };
  return calls;
}

async function api(pathname, body, extraHeaders = {}) {
  const req = new Request('https://deployer.test' + pathname, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-cf-token': TOKEN, 'cf-connecting-ip': '1.2.3.' + Math.floor(Math.random() * 250), ...extraHeaders },
    body: JSON.stringify(body)
  });
  const res = await worker.fetch(req);
  return { status: res.status, data: await res.json() };
}

let passed = 0;
const ok = name => { passed++; console.log('  ✓ ' + name); };

// ۱) پارس wrangler.toml (cron، vars، R2)
{
  const t = parseWranglerToml(`name = "x"\nmain = "_worker.js"\n[vars]\nBRAND = "alireza-tune"\n[[d1_databases]]\nbinding = "DB"\ndatabase_name = "x-db"\n[[r2_buckets]]\nbinding = "FILES"\nbucket_name = "my-bucket"\n[triggers]\ncrons = ["*/15 * * * *", "0 3 * * *"]\n`);
  assert.deepEqual(t.crons, ['*/15 * * * *', '0 3 * * *']);
  assert.deepEqual(t.vars, [{ name: 'BRAND', text: 'alireza-tune' }]);
  assert.deepEqual(t.r2, [{ name: 'FILES', bucket: 'my-bucket' }]);
  assert.equal(t.d1[0].name, 'DB');
  ok('پارس wrangler.toml: cron، vars، R2 و D1');
}

// ۲) خواندن ZIP و حذف پوشهٔ ریشه
{
  const zip = makeZip([['repo-main/a.txt', 'A'], ['repo-main/sub/b.txt', 'B']]);
  const files = stripTopFolder(await readZip(zip));
  assert.deepEqual(files.map(f => f.path).sort(), ['a.txt', 'sub/b.txt']);
  ok('خواندن ZIP و حذف پوشهٔ ریشه');
}

// ۳) تشخیص و استقرار پنل واقعی (panel/) با D1 خودکار، vars و cron
{
  const calls = installMock();
  const entries = ['_worker.js', 'wrangler.toml', 'schema.sql'].map(f => ['panel-main/' + f, fs.readFileSync(path.join(root, 'panel', f))]);
  const zip = makeZip(entries);
  const source = { type: 'zip', base64: b64(zip) };

  const inspect = await api('/api/inspect', { source });
  assert.equal(inspect.data.success, true, JSON.stringify(inspect.data));
  assert.equal(inspect.data.detection.mainFile, '_worker.js');
  assert.deepEqual(inspect.data.detection.crons, ['*/15 * * * *']);
  assert.ok(inspect.data.detection.bindings.some(b => b.type === 'd1' && b.name === 'DB'));
  assert.ok(inspect.data.detection.bindings.some(b => b.type === 'plain_text' && b.name === 'BRAND'));
  ok('تشخیص پنل: ورودی، D1، BRAND و cron');

  const deploy = await api('/api/deploy', { source, options: { accountId: ACCOUNT, name: 'my-panel', _sleep: async () => {} } });
  assert.equal(deploy.data.success, true, JSON.stringify(deploy.data));
  assert.match(deploy.data.url, /^https:\/\/my-panel\.demo\.workers\.dev$/);
  assert.ok(calls.some(c => c.url.endsWith('/d1/database') && c.method === 'POST'), 'D1 باید خودکار ساخته شود');
  assert.ok(calls.some(c => c.url.includes('/query')), 'schema.sql باید اجرا شود');
  const sched = calls.find(c => c.url.endsWith('/schedules'));
  assert.ok(sched && JSON.parse(sched.body)[0].cron === '*/15 * * * *', 'cron باید ثبت شود');
  const put = calls.find(c => /\/workers\/scripts\/my-panel$/.test(c.url) && c.method === 'PUT');
  const metaText = Buffer.from(put.body).toString('utf8');
  assert.ok(metaText.includes('"main_module":"_worker.js"') && metaText.includes('d1-uuid-1234') && metaText.includes('BRAND'));
  assert.ok(!JSON.stringify(deploy.data).includes(TOKEN), 'توکن نباید در پاسخ بیاید');
  ok('استقرار پنل: D1 خودکار + schema + vars + cron + بدون نشت توکن');
}

// ۴) استقرار پروژهٔ ساده‌ای شبیه edgetunnel (ورکر تک‌فایلی بدون binding)
{
  const calls = installMock();
  const worker1 = 'export default { async fetch(request) { return new Response("hi"); } };';
  const zip = makeZip([
    ['edgetunnel-main/_worker.js', worker1],
    ['edgetunnel-main/wrangler.toml', 'name = "v20251104"\nmain = "_worker.js"\ncompatibility_date = "2025-11-04"\nkeep_vars = true\n'],
    ['edgetunnel-main/.github/workflows/sync.yml', 'name: x'],
    ['edgetunnel-main/README.md', '# x']
  ]);
  const res = await api('/api/deploy', { source: { type: 'zip', base64: b64(zip) }, options: { accountId: ACCOUNT, name: 'edge-one', _sleep: async () => {} } });
  assert.equal(res.data.success, true, JSON.stringify(res.data));
  assert.equal(res.data.detection.mainFile, '_worker.js');
  assert.ok(!calls.some(c => c.url.endsWith('/d1/database')), 'D1 نباید ساخته شود');
  assert.ok(!calls.some(c => c.url.endsWith('/schedules')), 'cron نباید ثبت شود');
  ok('استقرار ورکر تک‌فایلی (edgetunnel): بدون D1 و بدون cron');
}

// ۴-ب) ورکر چندفایلی: importهای نسبی و فایل‌های هم‌نام در پوشه‌های دیگر
{
  const calls = installMock();
  const zip = makeZip([
    ['proj-main/wrangler.toml', 'name = "multi"\nmain = "src/index.js"\n'],
    ['proj-main/src/index.js', "import { hi } from './util.js';\nexport default { fetch() { return new Response(hi()); } };"],
    ['proj-main/src/util.js', 'export const hi = () => "hi";'],
    ['proj-main/other/index.js', 'export default { fetch() { return new Response("WRONG"); } };']
  ]);
  const res = await api('/api/deploy', { source: { type: 'zip', base64: b64(zip) }, options: { accountId: ACCOUNT, name: 'multi', _sleep: async () => {} } });
  assert.equal(res.data.success, true, JSON.stringify(res.data));
  const put = calls.find(c => /\/workers\/scripts\/multi$/.test(c.url) && c.method === 'PUT');
  const text = Buffer.from(put.body).toString('utf8');
  assert.ok(text.includes('"main_module":"index.js"') && text.includes('name="util.js"') && !text.includes('WRONG'));
  ok('ورکر چندفایلی: importهای نسبی درست و بدون قاطی‌شدن فایل‌های هم‌نام');
}

// ۵) امنیت: Origin بیگانه و آدرس خصوصی (SSRF)
{
  installMock();
  const bad = await api('/api/inspect', { source: { type: 'text', content: 'x' } }, { origin: 'https://evil.example' });
  assert.equal(bad.status, 403);
  const ssrf = await api('/api/inspect', { source: { type: 'url', url: 'http://169.254.169.254/latest/meta-data' } });
  assert.equal(ssrf.data.success, false);
  ok('امنیت: CSRF و SSRF مسدود است');
}

// ۶) detectProject: ورکر کلاسیک و استاتیک
{
  const classic = detectProject([{ path: 'w.js', data: enc.encode('addEventListener("fetch", e => e.respondWith(new Response("x")))') }]);
  assert.equal(classic.kind, 'worker-classic');
  const staticSite = detectProject([{ path: 'index.html', data: enc.encode('<h1>x</h1>') }]);
  assert.equal(staticSite.mode, 'pages');
  ok('تشخیص ورکر کلاسیک و سایت استاتیک');
}

console.log('\n🎉 ' + passed + ' تست دودی موفق بود');
