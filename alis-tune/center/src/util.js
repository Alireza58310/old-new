// ابزارهای رمزنگاری و کمکی کنترل سنتر (فقط WebCrypto، بدون وابستگی)
const enc = new TextEncoder();
const dec = new TextDecoder();

export function b64url(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromB64url(text) {
  const b64 = String(text).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  return Uint8Array.from(bin, c => c.charCodeAt(0));
}

export function randomBytes(n) {
  return crypto.getRandomValues(new Uint8Array(n));
}

export function randomToken(n = 32) {
  return b64url(randomBytes(n));
}

export function randomId() {
  return crypto.randomUUID();
}

export async function sha256Hex(input) {
  const data = typeof input === 'string' ? enc.encode(input) : input;
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return Array.from(d, b => b.toString(16).padStart(2, '0')).join('');
}

// مقایسهٔ زمان‌ثابت دو رشته
export function safeEqual(a, b) {
  const x = enc.encode(String(a));
  const y = enc.encode(String(b));
  let diff = x.length ^ y.length;
  const len = Math.max(x.length, y.length);
  for (let i = 0; i < len; i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}

// PBKDF2-SHA256 با ۱۰۰۰۰۰ تکرار (سقف مجاز Workers)
const ITER = 100000;
export async function hashPassword(password, saltB64 = '') {
  const salt = saltB64 ? fromB64url(saltB64) : randomBytes(16);
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: ITER }, key, 256);
  return { hash: b64url(new Uint8Array(bits)), salt: b64url(salt) };
}

export async function verifyPassword(password, hash, salt) {
  const r = await hashPassword(password, salt);
  return safeEqual(r.hash, hash);
}

// AES-GCM برای ذخیرهٔ توکن‌های کلادفلر؛ کلید از APP_SECRET مشتق می‌شود
async function aesKey(secret) {
  const raw = await crypto.subtle.digest('SHA-256', enc.encode('cc-tokens:' + secret));
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function encryptText(secret, plain) {
  const iv = randomBytes(12);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(secret), enc.encode(plain)));
  return b64url(iv) + '.' + b64url(ct);
}

export async function decryptText(secret, packed) {
  const [iv, ct] = String(packed).split('.');
  const out = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64url(iv) }, await aesKey(secret), fromB64url(ct));
  return dec.decode(out);
}

export const NAME_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
export function randomName(prefix = 'docs') {
  const b = randomBytes(5);
  return prefix + '-' + Array.from(b, x => NAME_ALPHABET[x % NAME_ALPHABET.length]).join('');
}

export function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers }
  });
}

export function clampStr(v, max) {
  return String(v == null ? '' : v).slice(0, max);
}

export const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,24}$/;
