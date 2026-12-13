// ساخت باندل تک‌فایلی استقراردهنده برای ورکر راه‌انداز (bootstrap/worker.js)
// خروجی: dist/deployer.js + dist/deployer.json (استقراردهنده)
//        dist/control-center.js + dist/control-center.json (پنل اصلی = کنترل سنتر، از panel/_worker.js)
// هر مانیفست شامل نسخه، حجم و هش SHA-256 است و ورکر راه‌انداز با آن فایل را راستی‌آزمایی می‌کند.
// اجرا:  npm run bundle
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { parseWranglerToml } from '../src/detect.js';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const esbuild = require('esbuild');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
const outfile = path.join(root, 'dist', 'deployer.js');
await esbuild.build({
  entryPoints: [path.join(root, 'src', 'index.js')],
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: 'es2022',
  minify: true,
  legalComments: 'none',
  charset: 'utf8',
  outfile
});

const code = fs.readFileSync(outfile);
const manifest = {
  name: pkg.name,
  version: pkg.version,
  file: 'deployer.js',
  bytes: code.length,
  sha256: crypto.createHash('sha256').update(code).digest('hex')
};
fs.writeFileSync(path.join(root, 'dist', 'deployer.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log('✅ dist/deployer.js', (code.length / 1024).toFixed(1) + ' KB', 'sha256', manifest.sha256.slice(0, 16) + '…');

// ── کنترل سنتر: باندل آمادهٔ پنل (panel/_worker.js) + مشخصات استقرار ──────────
const panelDir = path.join(root, 'panel');
const panelBundle = fs.readFileSync(path.join(panelDir, '_worker.js'));
const panelVersion = JSON.parse(fs.readFileSync(path.join(panelDir, 'version.json'), 'utf8'));
const toml = parseWranglerToml(fs.readFileSync(path.join(panelDir, 'wrangler.toml'), 'utf8'));
fs.writeFileSync(path.join(root, 'dist', 'control-center.js'), panelBundle);
const ccManifest = {
  name: 'control-center',
  version: panelVersion.version,
  file: 'control-center.js',
  bytes: panelBundle.length,
  sha256: crypto.createHash('sha256').update(panelBundle).digest('hex'),
  compatibilityDate: toml.compatibilityDate || '2024-11-06',
  crons: toml.crons,
  vars: Object.fromEntries(toml.vars.map(v => [v.name, v.text])),
  // پنل هر دو را خودش تشخیص می‌دهد: D1 با نام DB (اجباری برای ماندگاری) و KV با نام KV (اختیاری، کش مسیر ادمین)
  bindings: [
    { type: 'd1', name: 'DB', suffix: 'db' },
    { type: 'kv_namespace', name: 'KV', suffix: 'kv' }
  ]
};
fs.writeFileSync(path.join(root, 'dist', 'control-center.json'), JSON.stringify(ccManifest, null, 2) + '\n');
console.log('✅ dist/control-center.js', (panelBundle.length / 1024).toFixed(1) + ' KB', 'v' + ccManifest.version, 'sha256', ccManifest.sha256.slice(0, 16) + '…');
