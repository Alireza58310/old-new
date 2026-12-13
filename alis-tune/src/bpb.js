// ============================================================================
// پشتیبانی از پنل‌های BPB / Alireza: این پنل‌ها یک const EMBEDED_SETTINGS در سورس‌شان
// می‌خوانند (UUID، رمز ورود، مسیر امن و ...). این ماژول همان کاری را می‌کند که
// دپلوییر Alireza Wizard انجام می‌داد: تشخیص خودکار این نوع سورس و جاسازی تنظیمات
// تازه و تصادفی، بدون نیاز به تنظیم دستی کاربر.
// ============================================================================

const PATH_CHARSET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456780-_';
const PASS_CHARSET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!@$&*_-+;:,.';

function randString(charset, minLen, maxLen) {
  const len = minLen + Math.floor(Math.random() * (maxLen - minLen + 1));
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < len; i++) out += charset[bytes[i] % charset.length];
  return out;
}

// بذر هر استقرار کلیدهای شیء را هم به‌هم می‌ریزد تا امضای بایتی یکتا بماند
function shuffleKeys(obj) {
  const keys = Object.keys(obj);
  for (let i = keys.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [keys[i], keys[j]] = [keys[j], keys[i]];
  }
  const out = {};
  for (const k of keys) out[k] = obj[k];
  return out;
}

// سورس BPB/Alireza همیشه یا با Object.assign(globalThis شروع می‌شود یا به‌محض build
// شامل EMBEDED_SETTINGS است؛ هر دو حالت را پوشش می‌دهد.
export function isBpbBuild(code) {
  return code.startsWith('Object.assign(globalThis') || code.includes('EMBEDED_SETTINGS');
}

export function freshBpbSettings({ accountId, token, mainDomain, email, securePath }) {
  return shuffleKeys({
    accID: accountId, accEmail: email || '', apiToken: token,
    vlUUID: crypto.randomUUID(), trPass: randString(PASS_CHARSET, 16, 20),
    securePath: securePath || randString(PATH_CHARSET, 12, 16),
    proxyIpMode: 'proxyip', proxyIPs: [], prefixes: [], fallback: '', dohUrl: '',
    mainDomain
  });
}

// تنظیمات را درست قبل از سورس اصلی به‌صورت یک const تزریق می‌کند - خود سورس دست‌نخورده می‌ماند
export function embedBpbSettings(sourceText, settings) {
  return `const EMBEDED_SETTINGS = ${JSON.stringify(settings)};${sourceText}`;
}
