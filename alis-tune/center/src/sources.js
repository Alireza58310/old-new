// منابع آمادهٔ استقرار + دریافت راستی‌آزمایی‌شدهٔ باندل پنل از گیت‌هاب
import { sha256Hex } from './util.js';

export const DEFAULT_PANEL_REPO = 'Alireza58310/old-new';
export const DEFAULT_BRANCH = 'main';
const BUNDLE_DIR = 'alis-tune/dist';
const MAX_BYTES = 8 * 1024 * 1024;
const EDGETUNNEL_URL = 'https://raw.githubusercontent.com/cmliu/edgetunnel/main/_worker.js';

export const SOURCE_LIST = [
  {
    id: 'panel',
    label: 'پنل ALIREZA TUNE',
    desc: 'پنل چندکاربره با D1 و KV خودکار، مسیر رندوم و کرون. آخرین نسخهٔ منتشرشده با چک‌سام راستی‌آزمایی می‌شود.',
    badges: ['D1', 'KV', 'Cron']
  },
  {
    id: 'edgetunnel',
    label: 'edgetunnel',
    desc: 'ورکر edgetunnel (cmliu) با KV خودکار. رمز ادمین را تعیین می‌کنی و پنل روی /admin باز می‌شود.',
    badges: ['KV', '/admin']
  },
  {
    id: 'github',
    label: 'مخزن گیت‌هاب دلخواه',
    desc: 'هر مخزن یا پوشه‌ای از گیت‌هاب (عمومی یا خصوصی با توکن). ورودی و bindingها از wrangler.toml خوانده می‌شود.',
    badges: ['GitHub']
  },
  {
    id: 'url',
    label: 'فایل ورکر از آدرس',
    desc: 'آدرس مستقیم یک فایل ورکر (https). ',
    badges: ['URL']
  },
  {
    id: 'upload',
    label: 'آپلود فایل یا زیپ',
    desc: 'فایل ورکر (.js) یا زیپ پروژه را از دستگاهت بفرست.',
    badges: ['ZIP']
  }
];

function mirrors(repo, branch, file) {
  const bust = '?cb=' + Date.now();
  return [
    `https://raw.githubusercontent.com/${repo}/${branch}/${BUNDLE_DIR}/${file}${bust}`,
    `https://cdn.jsdelivr.net/gh/${repo}@${branch}/${BUNDLE_DIR}/${file}`,
    `https://raw.githack.com/${repo}/${branch}/${BUNDLE_DIR}/${file}${bust}`
  ];
}

async function fetchBytes(url, limit = MAX_BYTES) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 20000);
  try {
    const res = await fetch(url, { signal: ctl.signal, redirect: 'follow', headers: { 'User-Agent': 'alireza-tune-center/1.0' } });
    if (!res.ok) return null;
    const bytes = new Uint8Array(await res.arrayBuffer());
    return bytes.length && bytes.length <= limit ? bytes : null;
  } catch (_e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// باندل پنل را از آینه‌ها می‌گیرد و فقط وقتی هش SHA-256 با مانیفست یکی باشد می‌پذیرد
export async function loadPanelBundle(repo, branch, log) {
  let manifest = null;
  for (const url of mirrors(repo, branch, 'panel.json')) {
    const bytes = await fetchBytes(url, 200000);
    if (!bytes) continue;
    try {
      const m = JSON.parse(new TextDecoder().decode(bytes));
      if (m && /^[a-f0-9]{64}$/.test(m.sha256 || '') && m.file === 'panel.js') { manifest = m; break; }
    } catch (_e) { /* آینهٔ بعدی */ }
  }
  if (!manifest) throw new Error('مانیفست پنل (panel.json) از گیت‌هاب خوانده نشد؛ فایل‌های alis-tune/dist را در مخزن بررسی کن');
  log('ok', 'پنل: نسخهٔ ' + (manifest.version || '؟') + ' · ' + Math.round((manifest.bytes || 0) / 1024) + ' KB');
  for (const url of mirrors(repo, branch, manifest.file)) {
    const bytes = await fetchBytes(url);
    if (!bytes) continue;
    if ((await sha256Hex(bytes)) !== manifest.sha256) { log('warn', 'آینه‌ای نسخهٔ ناهم‌خوان داشت؛ آینهٔ بعدی'); continue; }
    log('ok', 'هش SHA-256 پنل با مانیفست یکی است');
    return { bytes, manifest };
  }
  throw new Error('فایل پنل با هش مانیفست نخواند (احتمالاً کش گیت‌هاب)؛ چند دقیقه بعد دوباره تلاش کن');
}

export async function loadEdgetunnel(log) {
  const bytes = await fetchBytes(EDGETUNNEL_URL);
  if (!bytes) throw new Error('دریافت edgetunnel از گیت‌هاب ناموفق بود');
  const head = new TextDecoder().decode(bytes.subarray(0, 4000));
  if (!/export\s+default|addEventListener/.test(new TextDecoder().decode(bytes.subarray(bytes.length - 3000)) + head)) {
    throw new Error('فایل دریافتی شبیه ورکر نیست');
  }
  log('ok', 'edgetunnel دریافت شد (' + Math.round(bytes.length / 1024) + ' KB)');
  return bytes;
}
