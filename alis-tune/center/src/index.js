// ALIREZA TUNE — کنترل سنتر (Control Center)
// ورکر کلادفلر + D1: حساب کاربری، توکن‌ها، ویزارد استقرار، مدیریت ورکرها، لاگ و بکاپ.
import { runDeploy } from '../../src/index.js';
import { cf, listAccounts, deleteScript, CfError } from '../../src/cf.js';
import { ensureSchema, getSetting, setSetting, logActivity } from './store.js';
import { currentUser, register, login, logout, changePassword } from './auth.js';
import {
  json, clampStr, randomId, randomName, randomToken, encryptText, decryptText
} from './util.js';
import { SOURCE_LIST, DEFAULT_PANEL_REPO, DEFAULT_BRANCH, loadPanelBundle, loadEdgetunnel } from './sources.js';
import { renderApp } from './ui.js';

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,53}$/;
const VAR_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const SRC_IDS = new Set(SOURCE_LIST.map(s => s.id));

// ── کمکی‌ها ────────────────────────────────────────────────────────────────
const rows = async (stmt) => (await stmt.all()).results || [];
const fail = (message, status = 400, extra = {}) => json({ success: false, message, ...extra }, status);
const sleepDefault = ms => new Promise(r => setTimeout(r, ms));

async function appSecret(env, db) {
  if (env.APP_SECRET) return String(env.APP_SECRET);
  let s = await getSetting(db, 'app_secret', '');
  if (!s) { s = randomToken(32); await setSetting(db, 'app_secret', s); }
  return s;
}

function clientIp(request) {
  return request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || 'local';
}

function sameOrigin(request, url) {
  const origin = request.headers.get('origin');
  return !origin || origin === url.origin;
}

function ndjson(ctx, task) {
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const te = new TextEncoder();
  const send = obj => writer.write(te.encode(JSON.stringify(obj) + '\n')).catch(() => {});
  const run = (async () => {
    try { await task(send); }
    catch (err) { await send({ type: 'result', success: false, message: 'خطای غیرمنتظره: ' + clampStr(err && err.message || err, 200) }); }
    finally { await writer.close().catch(() => {}); }
  })();
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(run);
  return new Response(readable, {
    headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no', 'X-Content-Type-Options': 'nosniff' }
  });
}

async function loadToken(db, secret, user, tokenId) {
  const row = await db.prepare('SELECT * FROM cf_tokens WHERE id = ? AND user_id = ?').bind(String(tokenId || ''), user.id).first();
  if (!row) return null;
  return { row, token: await decryptText(secret, row.token_enc) };
}

function publicWorker(w) {
  let meta = {};
  try { meta = JSON.parse(w.meta || '{}'); } catch (_e) { meta = {}; }
  return {
    id: w.id, name: w.name, source: w.source, sourceLabel: w.source_label, url: w.url, panelUrl: w.panel_url,
    status: w.status, lastHttp: w.last_http, lastCheck: w.last_check, tokenId: w.token_id,
    createdAt: w.created_at, updatedAt: w.updated_at,
    hasD1: Boolean(meta.resources && meta.resources.d1), hasKV: Boolean(meta.resources && meta.resources.kv)
  };
}

async function probe(url) {
  try {
    const res = await fetch(url, { redirect: 'follow', headers: { 'User-Agent': 'alireza-tune-center/1.0' } });
    const text = (await res.text()).slice(0, 3000);
    const bad = /error\s*(code)?\s*[:#]?\s*1101/i.test(text) || /worker threw (a )?(runtime )?exception/i.test(text);
    return { http: res.status, status: bad ? 'error' : (res.status < 500 && res.status !== 404 ? 'ok' : 'error') };
  } catch (_e) {
    return { http: 0, status: 'error' };
  }
}

// ── ساخت ورودی استقرار از روی درخواست کاربر ───────────────────────────────
async function buildDeploy(env, body, existing, log) {
  const src = body.source || {};
  if (!SRC_IDS.has(src.id)) throw new Error('منبع استقرار معتبر نیست');
  const settings = body.settings || {};
  const meta = existing ? safeParse(existing.meta) : {};
  const plainVars = [];
  const secretVars = existing && meta.vars_plain ? { ...meta.vars_plain } : {};
  let preResolved = null;
  let source = null;
  let wantD1 = false, wantKV = false, crons, compat, panelKind = '';
  const ref = { id: src.id };

  if (src.id === 'panel') {
    const repo = clampStr(env.PANEL_REPO || DEFAULT_PANEL_REPO, 120);
    const branch = clampStr(env.PANEL_BRANCH || DEFAULT_BRANCH, 60);
    const { bytes, manifest } = await loadPanelBundle(repo, branch, log);
    preResolved = { files: [{ path: '_worker.js', data: bytes }], origin: 'پنل ALIREZA TUNE' };
    for (const [k, v] of Object.entries(manifest.vars || {})) secretVars[k] = String(v);
    crons = Array.isArray(manifest.crons) ? manifest.crons : [];
    compat = manifest.compatibilityDate;
    wantD1 = true; wantKV = true; panelKind = 'panel';
  } else if (src.id === 'edgetunnel') {
    const bytes = await loadEdgetunnel(log);
    preResolved = { files: [{ path: '_worker.js', data: bytes }], origin: 'edgetunnel' };
    const pw = clampStr(settings.adminPassword, 100) || secretVars.ADMIN || randomToken(9);
    secretVars.ADMIN = pw;
    wantKV = true; panelKind = 'edgetunnel';
  } else if (src.id === 'github') {
    source = { type: 'github', repo: clampStr(src.repo, 200), branch: clampStr(src.branch, 100), path: clampStr(src.path, 200), token: clampStr(src.ghToken, 200) };
    ref.repo = source.repo; ref.branch = source.branch; ref.path = source.path;
    wantD1 = Boolean(settings.createD1); wantKV = Boolean(settings.createKV);
  } else if (src.id === 'url') {
    source = { type: 'url', url: clampStr(src.url, 500) };
    ref.url = source.url;
    wantD1 = Boolean(settings.createD1); wantKV = Boolean(settings.createKV);
  } else {
    // upload
    if (src.type === 'zip') source = { type: 'zip', base64: clampStr(src.base64, 18 * 1024 * 1024) };
    else source = { type: 'text', content: clampStr(src.content, 8 * 1024 * 1024), name: clampStr(src.fileName, 100) || '_worker.js' };
    wantD1 = Boolean(settings.createD1); wantKV = Boolean(settings.createKV);
  }

  for (const v of Array.isArray(settings.vars) ? settings.vars.slice(0, 30) : []) {
    if (v && VAR_RE.test(v.name || '')) secretVars[v.name] = clampStr(v.value, 1000);
  }
  for (const [name, text] of Object.entries(secretVars)) plainVars.push({ type: 'plain_text', name, text });

  const extra = [...plainVars];
  const res = meta.resources || {};
  if (existing && res.d1) { extra.push({ type: 'd1', name: 'DB', id: res.d1 }); wantD1 = false; }
  if (existing && res.kv) { extra.push({ type: 'kv_namespace', name: 'KV', namespace_id: res.kv }); wantKV = false; }

  return { preResolved, source, ref, panelKind, secretVars, options: {
    createD1: wantD1, createKV: wantKV, extraBindings: extra, crons, compatibilityDate: compat, obfuscate: settings.obfuscate !== false
  } };
}

function safeParse(text) { try { return JSON.parse(text || '{}'); } catch (_e) { return {}; } }

async function readAdminPath(token, accountId, dbId, sleep) {
  for (let i = 0; i < 4; i++) {
    if (i) await sleep(3000);
    try {
      const data = await cf(token, `/accounts/${accountId}/d1/database/${dbId}/query`, {
        method: 'POST', body: { sql: "SELECT value FROM system_config WHERE key = 'admin_path'" }
      });
      const value = data.result && data.result[0] && data.result[0].results && data.result[0].results[0] && String(data.result[0].results[0].value || '').trim();
      if (value && /^[\w-]{8,80}$/.test(value)) return value;
    } catch (_e) { /* هنوز ساخته نشده */ }
  }
  return '';
}

// استقرار جدید یا بروزرسانی؛ خروجی لاگ زندهٔ NDJSON
async function deployFlow({ env, db, secret, user, body, existing, send }) {
  const log = (level, text) => send({ type: 'log', level, text });
  const loaded = await loadToken(db, secret, user, existing ? existing.token_id : body.tokenId);
  if (!loaded) { await send({ type: 'result', success: false, message: 'توکن کلادفلر پیدا نشد؛ ابتدا یک توکن اضافه کن' }); return; }
  const { row: tokenRow, token } = loaded;

  let name = existing ? existing.name : String(body.name || '').trim().toLowerCase();
  if (!existing && !name) name = randomName('docs');
  if (!NAME_RE.test(name)) { await send({ type: 'result', success: false, message: 'نام ورکر فقط a-z، 0-9 و - باشد و با حرف یا رقم شروع شود' }); return; }
  if (!existing) {
    const dup = await db.prepare('SELECT id FROM workers WHERE user_id = ? AND account_id = ? AND name = ?').bind(user.id, tokenRow.account_id, name).first();
    if (dup) { await send({ type: 'result', success: false, message: 'ورکری با این نام در همین حساب ثبت شده؛ برای تغییر از «بروزرسانی» استفاده کن' }); return; }
  }

  let built;
  try {
    log('step', (existing ? 'بروزرسانی «' : 'آماده‌سازی «') + name + '»…');
    const prev = existing ? (safeParse(existing.meta).sourceRef || {}) : {};
    const bodyForBuild = existing
      ? { source: { ...prev, ...(body.source || {}), id: prev.id }, settings: body.settings || {} }
      : body;
    built = await buildDeploy(env, bodyForBuild, existing, log);
  } catch (err) {
    await send({ type: 'result', success: false, message: clampStr(err && err.message, 300) });
    return;
  }

  const sleep = env.__sleep || sleepDefault;
  const { status, payload } = await runDeploy({
    token,
    accountHeader: tokenRow.account_id,
    preResolved: built.preResolved,
    onLog: e => { send({ type: 'log', level: e.level, text: e.text }); },
    body: {
      source: built.source || undefined,
      options: { ...built.options, accountId: tokenRow.account_id, name, mode: 'worker', _sleep: sleep }
    }
  });

  if (!payload.success && !payload.pending) {
    await logActivity(db, user.id, 'deploy', 'استقرار ناموفق: ' + name, payload.message);
    await send({ type: 'result', success: false, message: payload.message, status });
    return;
  }

  let panelUrl = '';
  const resources = payload.resources || {};
  if (built.panelKind === 'panel' && resources.d1) {
    const path = await readAdminPath(token, tokenRow.account_id, resources.d1, sleep);
    if (path) { panelUrl = payload.url + '/' + path + '#dashboard'; send({ type: 'log', level: 'ok', text: 'مسیر رندوم پنل ساخته شد' }); }
    else send({ type: 'log', level: 'warn', text: 'مسیر پنل هنوز ساخته نشده؛ یک‌بار آدرس ورکر را باز کن و دوباره از «ورکرها» بررسی کن' });
  } else if (built.panelKind === 'edgetunnel') {
    panelUrl = payload.url + '/admin';
  }

  const now = Date.now();
  const meta = {
    resources, sourceRef: built.ref, fingerprint: payload.fingerprint,
    vars_plain: built.secretVars
  };
  const sourceLabel = (SOURCE_LIST.find(s => s.id === built.ref.id) || {}).label || '';
  if (existing) {
    await db.prepare('UPDATE workers SET url = ?, panel_url = ?, status = ?, last_http = ?, last_check = ?, meta = ?, updated_at = ? WHERE id = ?')
      .bind(payload.url, panelUrl || existing.panel_url, payload.health && payload.health.ok ? 'ok' : 'unknown', payload.health ? payload.health.status : null, now, JSON.stringify(meta), now, existing.id).run();
  } else {
    await db.prepare('INSERT INTO workers (id, user_id, token_id, account_id, name, source, source_label, url, panel_url, status, last_http, last_check, meta, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .bind(randomId(), user.id, tokenRow.id, tokenRow.account_id, name, built.ref.id, sourceLabel, payload.url, panelUrl, payload.health && payload.health.ok ? 'ok' : 'unknown', payload.health ? payload.health.status : null, now, JSON.stringify(meta), now, now).run();
  }
  await db.prepare('UPDATE cf_tokens SET last_used = ? WHERE id = ?').bind(now, tokenRow.id).run();
  await logActivity(db, user.id, 'deploy', (existing ? 'بروزرسانی شد: ' : 'ورکر مستقر شد: ') + name, payload.url);

  const credentials = [];
  if (built.panelKind === 'edgetunnel') credentials.push({ label: 'رمز ادمین (ADMIN)', value: built.secretVars.ADMIN });
  await send({
    type: 'result', success: true, message: payload.message, name, url: payload.url, panelUrl, credentials,
    ready: Boolean(payload.health && payload.health.ok), version: ''
  });
}

// ── روتر ───────────────────────────────────────────────────────────────────
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = request.method;
    const db = env.DB;
    const brand = clampStr(env.BRAND || 'alireza-tune', 40);

    if (method === 'GET' && path === '/health') return json({ success: true, ok: true, name: 'alireza-tune-center' });
    if (!db) return fail('دیتابیس D1 (binding با نام DB) وصل نیست', 500);
    if (method === 'GET' && path === '/') {
      const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
      return new Response(renderApp({ brand, nonce }), {
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; style-src-attr 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
          'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'
        }
      });
    }
    if (!path.startsWith('/api/')) return fail('مسیر پیدا نشد', 404);

    await ensureSchema(db);
    const secret = await appSecret(env, db);
    const ip = clientIp(request);
    const mutating = method !== 'GET' && method !== 'HEAD';
    if (mutating) {
      if (!sameOrigin(request, url) || request.headers.get('x-cc') !== '1') return fail('درخواست نامعتبر است', 403);
    }
    let body = {};
    if (mutating && (request.headers.get('content-type') || '').includes('application/json')) {
      try { body = await request.json(); } catch (_e) { return fail('بدنهٔ JSON معتبر نیست'); }
    }

    // ── بدون نیاز به ورود ──
    if (method === 'GET' && path === '/api/session') {
      const user = await currentUser(db, request);
      const total = (await db.prepare('SELECT COUNT(*) AS n FROM users').first()).n;
      return json({
        success: true, user: user ? { id: user.id, email: user.email, role: user.role } : null,
        needsSetup: total === 0, setupKeyRequired: Boolean(env.SETUP_KEY),
        registrationOpen: (await getSetting(db, 'registration_open', '0')) === '1', brand
      });
    }
    if (method === 'POST' && path === '/api/register') return register(db, env, body, ip);
    if (method === 'POST' && path === '/api/login') return login(db, body, ip);

    const user = await currentUser(db, request);
    if (!user) return fail('ابتدا وارد شو', 401);
    const isAdmin = user.role === 'admin';

    if (method === 'POST' && path === '/api/logout') return logout(db, user);
    if (method === 'POST' && path === '/api/password') return changePassword(db, user, body);
    if (method === 'GET' && path === '/api/sources') return json({ success: true, sources: SOURCE_LIST });
    if (method === 'GET' && path === '/api/random-name') return json({ success: true, name: randomName('docs'), password: randomToken(9) });

    // ── داشبورد ──
    if (method === 'GET' && path === '/api/dashboard') {
      const tokens = (await db.prepare('SELECT COUNT(*) AS n FROM cf_tokens WHERE user_id = ?').bind(user.id).first()).n;
      const ws = await rows(db.prepare('SELECT status, COUNT(*) AS n FROM workers WHERE user_id = ? GROUP BY status').bind(user.id));
      const count = s => (ws.find(r => r.status === s) || { n: 0 }).n;
      const total = ws.reduce((a, r) => a + r.n, 0);
      const recent = await rows(db.prepare('SELECT id, kind, title, detail, created_at FROM activity WHERE user_id = ? ORDER BY id DESC LIMIT 8').bind(user.id));
      const users = isAdmin ? (await db.prepare('SELECT COUNT(*) AS n FROM users').first()).n : null;
      return json({ success: true, tokens, workers: { total, ok: count('ok'), error: count('error'), unknown: count('unknown') }, users, recent });
    }

    // ── توکن‌ها ──
    if (method === 'POST' && path === '/api/tokens/inspect') {
      const token = clampStr(body.token, 400).trim();
      if (!/^[A-Za-z0-9_\-]{20,200}$/.test(token)) return fail('قالب توکن درست نیست');
      try {
        const accounts = await listAccounts(token);
        if (!accounts.length) return fail('این توکن به هیچ حسابی دسترسی ندارد (Account Settings: Read لازم است)');
        return json({ success: true, accounts });
      } catch (err) { return fail(err instanceof CfError ? err.message : 'بررسی توکن ناموفق بود', 400); }
    }
    if (method === 'GET' && path === '/api/tokens') {
      const list = await rows(db.prepare('SELECT id, label, last4, account_id, account_name, created_at, last_used FROM cf_tokens WHERE user_id = ? ORDER BY created_at DESC').bind(user.id));
      return json({ success: true, tokens: list.map(t => ({ id: t.id, label: t.label, last4: t.last4, accountId: t.account_id, accountName: t.account_name, createdAt: t.created_at, lastUsed: t.last_used })) });
    }
    if (method === 'POST' && path === '/api/tokens') {
      const token = clampStr(body.token, 400).trim();
      const label = clampStr(body.label, 60).trim() || 'توکن من';
      if (!/^[A-Za-z0-9_\-]{20,200}$/.test(token)) return fail('قالب توکن درست نیست');
      let accounts;
      try { accounts = await listAccounts(token); }
      catch (err) { return fail(err instanceof CfError ? err.message : 'بررسی توکن ناموفق بود'); }
      const account = accounts.find(a => a.id === body.accountId) || (accounts.length === 1 ? accounts[0] : null);
      if (!account) return fail('حساب را انتخاب کن');
      const id = randomId();
      await db.prepare('INSERT INTO cf_tokens (id, user_id, label, token_enc, last4, account_id, account_name, created_at) VALUES (?,?,?,?,?,?,?,?)')
        .bind(id, user.id, label, await encryptText(secret, token), token.slice(-4), account.id, account.name, Date.now()).run();
      await logActivity(db, user.id, 'token', 'توکن ساخته شد', label + ' · ' + account.name);
      return json({ success: true, id });
    }
    let m = path.match(/^\/api\/tokens\/([\w-]{8,64})$/);
    if (m && method === 'DELETE') {
      const used = (await db.prepare('SELECT COUNT(*) AS n FROM workers WHERE token_id = ? AND user_id = ?').bind(m[1], user.id).first()).n;
      if (used) return fail('این توکن هنوز ' + used + ' ورکر دارد؛ ابتدا آن‌ها را حذف کن', 409);
      const res = await db.prepare('DELETE FROM cf_tokens WHERE id = ? AND user_id = ?').bind(m[1], user.id).run();
      if (!(res.meta && res.meta.changes)) return fail('توکن پیدا نشد', 404);
      await logActivity(db, user.id, 'token', 'توکن حذف شد');
      return json({ success: true });
    }

    // ── ورکرها ──
    if (method === 'GET' && path === '/api/workers') {
      const list = await rows(db.prepare('SELECT * FROM workers WHERE user_id = ? ORDER BY created_at DESC').bind(user.id));
      return json({ success: true, workers: list.map(publicWorker) });
    }
    if (method === 'POST' && path === '/api/workers/check-all') {
      const list = await rows(db.prepare('SELECT * FROM workers WHERE user_id = ? ORDER BY last_check ASC LIMIT 12').bind(user.id));
      for (const w of list) {
        const r = await probe(w.url);
        await db.prepare('UPDATE workers SET status = ?, last_http = ?, last_check = ? WHERE id = ?').bind(r.status, r.http, Date.now(), w.id).run();
      }
      return json({ success: true, checked: list.length });
    }
    if (method === 'POST' && path === '/api/deploy') {
      if (!body.tokenId) return fail('توکن را انتخاب کن');
      return ndjson(ctx, send => deployFlow({ env, db, secret, user, body, existing: null, send }));
    }
    m = path.match(/^\/api\/workers\/([\w-]{8,64})(\/(check|update|panel))?$/);
    if (m) {
      const worker = await db.prepare('SELECT * FROM workers WHERE id = ? AND user_id = ?').bind(m[1], user.id).first();
      if (!worker) return fail('ورکر پیدا نشد', 404);
      const action = m[3] || '';
      if (method === 'POST' && action === 'check') {
        const r = await probe(worker.url);
        await db.prepare('UPDATE workers SET status = ?, last_http = ?, last_check = ? WHERE id = ?').bind(r.status, r.http, Date.now(), worker.id).run();
        return json({ success: true, status: r.status, http: r.http });
      }
      if (method === 'POST' && action === 'update') {
        return ndjson(ctx, send => deployFlow({ env, db, secret, user, body, existing: worker, send }));
      }
      if (method === 'POST' && action === 'panel') {
        // دوباره‌خوانی مسیر رندوم پنل از D1
        const meta = safeParse(worker.meta);
        const loaded = await loadToken(db, secret, user, worker.token_id);
        if (!loaded || !(meta.resources || {}).d1) return fail('این ورکر D1 ندارد');
        const p = await readAdminPath(loaded.token, worker.account_id, meta.resources.d1, env.__sleep || sleepDefault);
        if (!p) return fail('مسیر پنل هنوز ساخته نشده؛ ابتدا آدرس ورکر را یک‌بار باز کن');
        const panelUrl = worker.url + '/' + p + '#dashboard';
        await db.prepare('UPDATE workers SET panel_url = ? WHERE id = ?').bind(panelUrl, worker.id).run();
        return json({ success: true, panelUrl });
      }
      if (method === 'DELETE' && !action) {
        const loaded = await loadToken(db, secret, user, worker.token_id);
        const meta = safeParse(worker.meta);
        const notes = [];
        if (loaded) {
          try { await deleteScript(loaded.token, worker.account_id, worker.name); notes.push('ورکر حذف شد'); }
          catch (err) { return fail('حذف ورکر از کلادفلر ناموفق بود: ' + clampStr(err.message, 150), 502); }
          const res = meta.resources || {};
          if (body.deleteResources) {
            if (res.d1 && res.createdD1) { try { await cf(loaded.token, `/accounts/${worker.account_id}/d1/database/${res.d1}`, { method: 'DELETE' }); notes.push('D1 حذف شد'); } catch (_e) { notes.push('حذف D1 ناموفق بود'); } }
            if (res.kv && res.createdKV) { try { await cf(loaded.token, `/accounts/${worker.account_id}/storage/kv/namespaces/${res.kv}`, { method: 'DELETE' }); notes.push('KV حذف شد'); } catch (_e) { notes.push('حذف KV ناموفق بود'); } }
          }
        } else notes.push('توکن پیدا نشد؛ فقط از لیست پاک شد');
        await db.prepare('DELETE FROM workers WHERE id = ?').bind(worker.id).run();
        await logActivity(db, user.id, 'deploy', 'ورکر حذف شد: ' + worker.name, notes.join(' · '));
        return json({ success: true, notes });
      }
    }

    // ── لاگ‌ها ──
    if (method === 'GET' && path === '/api/activity') {
      const kind = url.searchParams.get('kind');
      const list = (kind && ['token', 'deploy', 'auth'].includes(kind))
        ? await rows(db.prepare('SELECT id, kind, title, detail, created_at FROM activity WHERE user_id = ? AND kind = ? ORDER BY id DESC LIMIT 200').bind(user.id, kind))
        : await rows(db.prepare('SELECT id, kind, title, detail, created_at FROM activity WHERE user_id = ? ORDER BY id DESC LIMIT 200').bind(user.id));
      return json({ success: true, activity: list });
    }

    // ── بکاپ و بازیابی ──
    if (method === 'GET' && path === '/api/backup') {
      const withTokens = url.searchParams.get('tokens') === '1';
      const ws = await rows(db.prepare('SELECT * FROM workers WHERE user_id = ?').bind(user.id));
      const tk = await rows(db.prepare('SELECT * FROM cf_tokens WHERE user_id = ?').bind(user.id));
      const out = {
        format: 'alireza-tune-center-backup', version: 1, createdAt: Date.now(), email: user.email,
        tokens: await Promise.all(tk.map(async t => ({
          id: t.id, label: t.label, accountId: t.account_id, accountName: t.account_name,
          token: withTokens ? await decryptText(secret, t.token_enc) : null
        }))),
        workers: ws.map(w => ({ ...publicWorker(w), accountId: w.account_id, meta: safeParse(w.meta) }))
      };
      return new Response(JSON.stringify(out, null, 2), {
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': 'attachment; filename="center-backup.json"', 'Cache-Control': 'no-store' }
      });
    }
    if (method === 'POST' && path === '/api/restore') {
      const data = body.data;
      if (!data || data.format !== 'alireza-tune-center-backup' || !Array.isArray(data.workers) || !Array.isArray(data.tokens)) return fail('فایل بکاپ معتبر نیست');
      const idMap = new Map();
      let tokensAdded = 0, workersAdded = 0;
      for (const t of data.tokens.slice(0, 50)) {
        const existing = await db.prepare('SELECT id FROM cf_tokens WHERE user_id = ? AND account_id = ? AND label = ?').bind(user.id, clampStr(t.accountId, 64), clampStr(t.label, 60)).first();
        if (existing) { idMap.set(t.id, existing.id); continue; }
        if (!t.token || !/^[A-Za-z0-9_\-]{20,200}$/.test(t.token)) continue;
        const id = randomId();
        await db.prepare('INSERT INTO cf_tokens (id, user_id, label, token_enc, last4, account_id, account_name, created_at) VALUES (?,?,?,?,?,?,?,?)')
          .bind(id, user.id, clampStr(t.label, 60), await encryptText(secret, t.token), t.token.slice(-4), clampStr(t.accountId, 64), clampStr(t.accountName, 100), Date.now()).run();
        idMap.set(t.id, id); tokensAdded++;
      }
      for (const w of data.workers.slice(0, 200)) {
        const tokenId = idMap.get(w.tokenId);
        if (!tokenId || !NAME_RE.test(w.name || '')) continue;
        const dup = await db.prepare('SELECT id FROM workers WHERE user_id = ? AND account_id = ? AND name = ?').bind(user.id, clampStr(w.accountId, 64), w.name).first();
        if (dup) continue;
        const now = Date.now();
        await db.prepare('INSERT INTO workers (id, user_id, token_id, account_id, name, source, source_label, url, panel_url, status, meta, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
          .bind(randomId(), user.id, tokenId, clampStr(w.accountId, 64), w.name, SRC_IDS.has(w.source) ? w.source : 'url', clampStr(w.sourceLabel, 80), clampStr(w.url, 300), clampStr(w.panelUrl, 400), 'unknown', JSON.stringify(w.meta || {}).slice(0, 20000), now, now).run();
        workersAdded++;
      }
      await logActivity(db, user.id, 'system', 'بازیابی بکاپ', tokensAdded + ' توکن، ' + workersAdded + ' ورکر');
      return json({ success: true, tokensAdded, workersAdded });
    }

    // ── مدیریت (فقط ادمین) ──
    if (path === '/api/users' || path.startsWith('/api/users/') || path === '/api/settings') {
      if (!isAdmin) return fail('فقط ادمین', 403);
      if (method === 'GET' && path === '/api/users') {
        const list = await rows(db.prepare('SELECT id, email, role, disabled, created_at FROM users ORDER BY created_at ASC'));
        return json({ success: true, users: list.map(u => ({ id: u.id, email: u.email, role: u.role, disabled: Boolean(u.disabled), createdAt: u.created_at })) });
      }
      if (path === '/api/settings') {
        if (method === 'GET') return json({ success: true, registrationOpen: (await getSetting(db, 'registration_open', '0')) === '1' });
        if (method === 'POST') { await setSetting(db, 'registration_open', body.registrationOpen ? '1' : '0'); await logActivity(db, user.id, 'system', body.registrationOpen ? 'ثبت‌نام باز شد' : 'ثبت‌نام بسته شد'); return json({ success: true }); }
      }
      m = path.match(/^\/api\/users\/([\w-]{8,64})$/);
      if (m) {
        if (m[1] === user.id) return fail('روی حساب خودت نمی‌شود این کار را کرد', 400);
        if (method === 'POST') {
          await db.prepare('UPDATE users SET disabled = ? WHERE id = ?').bind(body.disabled ? 1 : 0, m[1]).run();
          if (body.disabled) await db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(m[1]).run();
          return json({ success: true });
        }
        if (method === 'DELETE') {
          for (const t of ['sessions', 'cf_tokens', 'workers', 'activity']) await db.prepare(`DELETE FROM ${t} WHERE user_id = ?`).bind(m[1]).run();
          await db.prepare('DELETE FROM users WHERE id = ?').bind(m[1]).run();
          await logActivity(db, user.id, 'system', 'کاربر حذف شد');
          return json({ success: true });
        }
      }
    }
    return fail('مسیر پیدا نشد', 404);
  }
};
