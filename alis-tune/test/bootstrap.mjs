// تست ورکر راه‌انداز با گیت‌هاب و Cloudflare ساختگی (بدون شبکه). اجرا: npm run test:bootstrap
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import boot from '../bootstrap/worker.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bundle = fs.readFileSync(path.join(root, 'dist', 'deployer.js'));
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'dist', 'deployer.json'), 'utf8'));
assert.equal(crypto.createHash('sha256').update(bundle).digest('hex'), manifest.sha256, 'dist/deployer.json با dist/deployer.js هماهنگ نیست؛ npm run bundle را اجرا کن');
const ccBundle = fs.readFileSync(path.join(root, 'dist', 'control-center.js'));
const ccManifest = JSON.parse(fs.readFileSync(path.join(root, 'dist', 'control-center.json'), 'utf8'));
assert.equal(crypto.createHash('sha256').update(ccBundle).digest('hex'), ccManifest.sha256, 'dist/control-center.* هماهنگ نیست؛ npm run bundle را اجرا کن');
assert.ok(ccBundle.equals(fs.readFileSync(path.join(root, 'panel', '_worker.js'))), 'dist/control-center.js باید همان panel/_worker.js باشد؛ npm run bundle');

const ACCOUNT = 'b'.repeat(32);
const TOKEN = 'K'.repeat(40);
let passed = 0;
const ok = n => { passed++; console.log('  ✓ ' + n); };

function mock({ staleRaw = false, healthy = true, existingScripts = [], existingResources = false } = {}) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url); const method = init.method || 'GET';
    calls.push({ url: u, method, body: init.body });
    const cfOk = result => new Response(JSON.stringify({ success: true, result }), { status: 200 });
    if (u.includes('/control-center.json')) return new Response(JSON.stringify(ccManifest), { status: 200 });
    if (u.includes('/control-center.js')) return new Response(ccBundle, { status: 200 });
    if (u.endsWith('/workers/scripts') && method === 'GET') return cfOk(existingScripts.map(id => ({ id })));
    if (/\/d1\/database\?name=/.test(u)) return cfOk(existingResources ? [{ name: decodeURIComponent(u.split('name=')[1]), uuid: 'd1-existing' }] : []);
    if (u.endsWith('/d1/database') && method === 'POST') return cfOk({ uuid: 'd1-new-uuid' });
    if (/\/d1\/database\/[^/]+\/query$/.test(u)) return cfOk([{ results: [{ value: 'panel-0123456789abcdef01234567' }] }]);
    if (u.includes('/storage/kv/namespaces?') && method === 'GET') return cfOk(existingResources ? [{ title: existingResources, id: 'kv-existing' }] : []);
    if (u.endsWith('/storage/kv/namespaces') && method === 'POST') return cfOk({ id: 'kv-new-id' });
    if (u.endsWith('/schedules') && method === 'PUT') return cfOk({ schedules: [] });
    if (/\/workers\/scripts\/[^/]+$/.test(u) && method === 'DELETE') return cfOk({});
    if (u.endsWith('.workers.dev/') || u.endsWith('.workers.dev')) return healthy ? new Response('hello', { status: 200 }) : new Response('error code: 1101', { status: 500 });
    if (u.includes('/deployer.json')) return new Response(JSON.stringify(manifest), { status: 200 });
    if (u.includes('/deployer.js')) {
      // آینهٔ اول (raw) قدیمی؛ آینهٔ دوم (jsDelivr) سالم
      if (staleRaw && u.startsWith('https://raw.githubusercontent.com')) return new Response('export default {};', { status: 200 });
      return new Response(bundle, { status: 200 });
    }
    if (u.endsWith('/workers/subdomain')) return cfOk({ subdomain: 'demo' });
    if (u.endsWith('/subdomain') && method === 'POST') return cfOk({ enabled: true });
    if (/\/workers\/scripts\/[^/]+$/.test(u) && method === 'PUT') return cfOk({ id: 'x' });
    if (u.endsWith('/accounts?per_page=50')) return cfOk([{ id: ACCOUNT, name: 'Main' }]);
    if (u.endsWith('.workers.dev/health')) {
      return healthy ? new Response('{"success":true,"name":"alireza-tune-deployer"}', { status: 200 }) : new Response('error code: 1101', { status: 500 });
    }
    return new Response(JSON.stringify({ success: false, errors: [{ code: 1, message: 'unmocked ' + u }] }), { status: 500 });
  };
  return calls;
}
const call = (p, { method = 'GET', body, headers = {} } = {}) => boot.fetch(
  new Request('https://boot.test' + p, { method, body: body ? JSON.stringify(body) : undefined, headers: { 'x-cf-token': TOKEN, 'content-type': 'application/json', 'cf-connecting-ip': '9.9.9.' + Math.floor(Math.random() * 250), ...headers } }),
  {}, {}, { sleep: async () => {} }
);

// ۱) صفحه و سلامت
{
  mock();
  const page = await call('/');
  const html = await page.text();
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /script-src 'nonce-/);
  assert.ok(html.includes('نصب استقراردهنده'));
  assert.equal((await (await call('/health')).json()).name, 'alireza-tune-bootstrap');
  ok('صفحه با CSP و nonce و مسیر سلامت');
}

// ۲) نصب کامل
{
  const calls = mock();
  const res = await call('/api/install', { method: 'POST', body: { accountId: ACCOUNT, name: 'alis-deployer' } });
  const data = await res.json();
  assert.equal(data.success, true, JSON.stringify(data));
  assert.equal(data.ready, true);
  assert.equal(data.url, 'https://alis-deployer.demo.workers.dev');
  const put = calls.find(c => c.method === 'PUT');
  assert.ok(put.url.endsWith('/workers/scripts/alis-deployer'));
  const meta = JSON.parse(await put.body.get('metadata').text());
  assert.equal(meta.main_module, 'deployer.js');
  const uploaded = Buffer.from(await put.body.get('deployer.js').arrayBuffer());
  assert.ok(uploaded.equals(bundle), 'باید همان باندل تأییدشده آپلود شود');
  assert.ok(!JSON.stringify(data).includes(TOKEN));
  ok('نصب: آپلود باندل دقیق، workers.dev و تست سلامت، بدون نشت توکن');
}

// ۳) آینهٔ قدیمی ردشده و آینهٔ بعدی استفاده می‌شود
{
  mock({ staleRaw: true });
  const data = await (await call('/api/install', { method: 'POST', body: { accountId: ACCOUNT } })).json();
  assert.equal(data.success, true, JSON.stringify(data));
  assert.ok(data.steps.some(s => s.level === 'warn' && /آینه/.test(s.text)));
  ok('هش ناهم‌خوان: آینهٔ قدیمی رد و آینهٔ بعدی پذیرفته می‌شود');
}

// ۴) اعتبارسنجی ورودی و امنیت
{
  mock();
  assert.equal((await (await call('/api/install', { method: 'POST', body: { accountId: 'bad' } })).json()).success, false);
  assert.equal((await (await call('/api/install', { method: 'POST', body: { accountId: ACCOUNT, name: 'Bad Name!' } })).json()).success, false);
  assert.equal((await (await call('/api/install', { method: 'POST', body: { accountId: ACCOUNT, repo: 'evil.com/../x' } })).json()).success, false);
  assert.equal((await call('/api/install', { method: 'POST', body: { accountId: ACCOUNT }, headers: { origin: 'https://evil.example' } })).status, 403);
  assert.equal((await call('/api/accounts', { headers: { 'x-cf-token': 'short' } })).status, 401);
  ok('اعتبارسنجی نام/مخزن/حساب، CSRF و توکن نامعتبر');
}

// ۵) ۱۱۰۱ → حذف و آپلود دوباره
{
  const calls = mock({ healthy: false });
  const data = await (await call('/api/install', { method: 'POST', body: { accountId: ACCOUNT } })).json();
  assert.equal(data.success, true);
  assert.equal(data.ready, false);
  assert.equal(calls.filter(c => c.method === 'PUT').length, 2, 'باید یک بار آپلود مجدد شود');
  ok('پاسخ ۱۱۰۱: حذف و آپلود مجدد خودکار');
}


// ۶) نصب کنترل سنتر: نام تصادفی + D1 + KV + vars + cron + مسیر پنل + استقراردهنده
{
  const calls = mock();
  const data = await (await call('/api/control-center', { method: 'POST', body: { accountId: ACCOUNT, random: true } })).json();
  assert.equal(data.success, true, JSON.stringify(data));
  const cc = data.controlCenter;
  assert.match(cc.name, /^studio-[a-z0-9]{6}$/);
  assert.equal(cc.url, `https://${cc.name}.demo.workers.dev`);
  assert.equal(cc.panelUrl, cc.url + '/panel-0123456789abcdef01234567#dashboard');
  assert.equal(cc.d1, true); assert.equal(cc.kv, true);
  assert.match(data.deployer.name, /^app-[a-z0-9]{6}$/);
  const put = calls.find(c => c.method === 'PUT' && c.url.endsWith('/workers/scripts/' + cc.name));
  const meta = JSON.parse(await put.body.get('metadata').text());
  assert.ok(meta.bindings.some(b => b.type === 'd1' && b.name === 'DB' && b.id === 'd1-new-uuid'));
  assert.ok(meta.bindings.some(b => b.type === 'kv_namespace' && b.name === 'KV' && b.namespace_id === 'kv-new-id'));
  assert.ok(meta.bindings.some(b => b.type === 'plain_text' && b.name === 'BRAND'));
  assert.ok(Buffer.from(await put.body.get('deployer.js').arrayBuffer()).equals(ccBundle), 'باید همان پنل تأییدشده آپلود شود');
  const sched = calls.find(c => c.url.endsWith('/schedules'));
  assert.equal(JSON.parse(sched.body)[0].cron, '*/15 * * * *');
  assert.ok(calls.some(c => c.url.endsWith('/d1/database') && c.method === 'POST'));
  assert.ok(!JSON.stringify(data).includes(TOKEN));
  ok('کنترل سنتر: نام تصادفی، D1+KV خودکار، BRAND، کرون، مسیر پنل و استقراردهنده');
}

// ۷) API بدون accountId (حساب واحد) با Bearer و بدون استقراردهنده
{
  mock();
  const res = await boot.fetch(new Request('https://boot.test/api/control-center', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json', 'cf-connecting-ip': '8.8.8.' + Math.floor(Math.random() * 250) },
    body: JSON.stringify({ random: true, withDeployer: false })
  }), {}, {}, { sleep: async () => {} });
  const data = await res.json();
  assert.equal(data.success, true, JSON.stringify(data));
  assert.equal(data.deployer, null);
  ok('API: Bearer، انتخاب خودکار تنها حساب، بدون استقراردهنده');
}

// ۸) بروزرسانی: D1 و KV موجود دوباره استفاده می‌شوند و ساخته نمی‌شوند
{
  const calls = mock({ existingScripts: ['my-center'], existingResources: 'my-center-kv' });
  const data = await (await call('/api/control-center', { method: 'POST', body: { accountId: ACCOUNT, name: 'my-center', withDeployer: false } })).json();
  assert.equal(data.success, true, JSON.stringify(data));
  assert.equal(data.controlCenter.name, 'my-center');
  assert.ok(!calls.some(c => c.url.endsWith('/d1/database') && c.method === 'POST'), 'D1 جدید نباید ساخته شود');
  assert.ok(!calls.some(c => c.url.endsWith('/storage/kv/namespaces') && c.method === 'POST'), 'KV جدید نباید ساخته شود');
  const meta = JSON.parse(await calls.find(c => c.method === 'PUT' && c.url.endsWith('/workers/scripts/my-center')).body.get('metadata').text());
  assert.ok(meta.bindings.some(b => b.id === 'd1-existing') && meta.bindings.some(b => b.namespace_id === 'kv-existing'));
  ok('بروزرسانی: بایندینگ‌های موجود دوباره استفاده می‌شوند');
}

// ۹) نام تصادفی و ۱۱۰۱ برای کنترل سنتر
{
  mock();
  const r = await (await call('/api/random-name')).json();
  assert.match(r.name, /^studio-[a-z0-9]{6}$/);
  const calls = mock({ healthy: false });
  const data = await (await call('/api/control-center', { method: 'POST', body: { accountId: ACCOUNT, withDeployer: false } })).json();
  assert.equal(data.success, true);
  assert.equal(calls.filter(c => c.method === 'PUT' && /\/workers\/scripts\/studio-/.test(c.url) && !c.url.endsWith('schedules')).length, 2);
  ok('نام تصادفی و بازیابی ۱۱۰۱ برای کنترل سنتر');
}

// ۱۰) اسکریپت داخل صفحه نحو معتبر دارد
{
  const html = await (await call('/')).text();
  const js = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1];
  new Function(js); // اگر نحو خراب باشد خطا می‌دهد
  assert.ok(html.includes('نصب کنترل سنتر') && html.includes('id="random"'));
  ok('رابط کاربری: اسکریپت معتبر و گزینهٔ نام تصادفی');
}

console.log('\n🎉 ' + passed + ' تست راه‌انداز موفق بود');
