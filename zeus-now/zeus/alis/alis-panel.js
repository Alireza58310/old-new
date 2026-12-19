import { connect } from "cloudflare:sockets";
const GLOBAL_TRAFFIC_CACHE = new Map();
// کش کوتاه‌مدت ردیف کاربر و تنظیم proxy_ip برای مسیر اتصال (WebSocket).
// قبلاً هر کانکشن جدید یه SELECT روی users (و یکی روی settings) می‌زد؛ یه تست سرعت با ده‌ها کانکشن موازی
// همه‌شون رو هم‌زمان می‌ریخت روی D1. حالا کانکشن‌های هم‌زمان یه کوئری مشترک استفاده می‌کنن (TTL کوتاه).
const USER_ROW_CACHE = new Map();
const USER_ROW_CACHE_TTL = 8000;
let PROXY_IP_CACHE = { t: 0, v: "", p: null };
function invalidateHotCaches() {
	USER_ROW_CACHE.clear();
	PROXY_IP_CACHE = { t: 0, v: "", p: null };
}
// مهم: فقط «نتیجه‌ی آماده» کش می‌شه، نه Promise. توی Workers یه Promise/I-O که تو ریکوئست A ساخته شده رو
// نمی‌شه توی ریکوئست B await کرد ("Cannot perform I/O on behalf of a different request").
// خطاهای گذرای D1 (شلوغی، قطع لحظه‌ای شبکه، تایم‌اوت) رو یکی-دو بار با تأخیر کوتاه دوباره امتحان می‌کنیم
// تا یه لحظه شلوغی دیتابیس مستقیم تبدیل به خطای ۱۱۰۱ یا قطع کانکشن نشه.
function isTransientD1Error(e) {
	const m = String((e && e.message) || e || "").toLowerCase();
	return m.includes("overloaded") || m.includes("network connection lost") || m.includes("timeout") || m.includes("timed out") || m.includes("temporarily") || m.includes("too many") || m.includes("reset") || m.includes("internal error") || m.includes("d1_error");
}
async function d1Retry(fn, tries = 3) {
	let lastErr;
	for (let i = 0; i < tries; i++) {
		try {
			return await fn();
		} catch (e) {
			lastErr = e;
			if (i === tries - 1 || !isTransientD1Error(e)) break;
			await new Promise((r) => setTimeout(r, 120 * (i + 1) + Math.floor(Math.random() * 120)));
		}
	}
	throw lastErr;
}
const USER_ROW_STALE_MAX = 10 * 60 * 1000;
async function getCachedUserRow(env, sql, key) {
	const ck = sql.length + "|" + key;
	const now = Date.now();
	const hit = USER_ROW_CACHE.get(ck);
	if (hit && now - hit.t < USER_ROW_CACHE_TTL) return hit.v;
	let row;
	try {
		row = await d1Retry(() => env.DB.prepare(sql).bind(key).first(), 2);
	} catch (e) {
		// اگه D1 موقتاً جواب نداد ولی تا ۱۰ دقیقه پیش همین کاربر رو داشتیم، به‌جای قطع کردن اتصال از نسخه‌ی قبلی استفاده می‌کنیم
		if (hit && now - hit.t < USER_ROW_STALE_MAX) return hit.v;
		throw e;
	}
	if (row) {
		USER_ROW_CACHE.set(ck, { t: Date.now(), v: row });
		if (USER_ROW_CACHE.size > 500) {
			const n2 = Date.now();
			for (const [k, e] of USER_ROW_CACHE) { if (n2 - e.t >= USER_ROW_CACHE_TTL) USER_ROW_CACHE.delete(k); }
			if (USER_ROW_CACHE.size > 500) USER_ROW_CACHE.clear();
		}
	}
	return row;
}
async function getCachedUserRowsLike(env, sql, key) {
	const ck = "L|" + sql.length + "|" + key;
	const now = Date.now();
	const hit = USER_ROW_CACHE.get(ck);
	if (hit && now - hit.t < USER_ROW_CACHE_TTL) return hit.v;
	let res;
	try {
		res = await d1Retry(() => env.DB.prepare(sql).bind(key).all(), 2);
	} catch (e) {
		if (hit && now - hit.t < USER_ROW_STALE_MAX) return hit.v;
		throw e;
	}
	if (res && res.results && res.results.length > 0) USER_ROW_CACHE.set(ck, { t: Date.now(), v: res });
	return res;
}
// کش کشور پروکسی‌ها برای ساخت ساب؛ قبلاً هر بار رفرش ساب، برای هر پروکسی بدون کشور یه اتصال به ip-api.com از راه همون پروکسی می‌زد
const SUB_COUNTRY_CACHE = new Map();
const SUB_COUNTRY_TTL_OK = 12 * 3600 * 1000;
const SUB_COUNTRY_TTL_FAIL = 10 * 60 * 1000;
const ACTIVE_CONNECTIONS_COUNT = new Map();
// آی‌پی‌های کلاینتِ کانکشن‌های زنده‌ی هر کاربر، فقط توی حافظه‌ی همین ایزوله: username -> Map(ip -> تعداد کانکشن).
// قبلاً برای هر بسته شدن کانکشن یه SELECT و UPDATE روی D1 می‌زدیم؛ بعد یه دانلود/تست سرعت سنگین که
// ده‌ها کانکشن هم‌زمان بسته می‌شن، این‌ها یهو رو D1 می‌ریخت و ورکر با ارور ۱۱۰۱ می‌بست.
const GLOBAL_ACTIVE_IPS = new Map();
// زمان آخرین چک هارتبیت هر (کاربر+آی‌پی)؛ جدا از GLOBAL_LAST_ACTIVE_WRITE چون اون توی sweep پاک می‌شه
const GLOBAL_HB_CHECK = new Map();
// حذف‌های در انتظارِ آی‌پی از D1 (برای جلوگیری از تکرار)
const PENDING_IP_REMOVALS = new Set();
// زمان آخرین نوشتن active_ips/last_active روی D1 برای هر کاربر (جدا از زمان‌بندی نوشتن ترافیک)
const GLOBAL_IP_WRITE_TS = new Map();
const GLOBAL_LAST_ACTIVE_WRITE = new Map();
const GLOBAL_LAST_DB_WRITE = new Map();
const GLOBAL_WRITE_LOCK = new Map();
const DNS_CACHE = new Map();
const USER_REQ_CACHE = new Map();
const LOGIN_ATTEMPTS = new Map();
let GLOBAL_REQ_COUNT = 0;
let GLOBAL_LAST_REQ_WRITE = 0;
const DNS_CACHE_TTL = 5 * 60 * 1000;
const DOH_RESOLVER = "https://cloudflare-dns.com/dns-query";
// این سه عدد قبلاً ۱۲۸KB/۱۶MB/۴۰۹۶ بودن که باعث می‌شد صف آپلود هر کانکشن خیلی بزرگ بشه؛
// زیر فشار (تست اسپید، چند کانکشن هم‌زمان) این باعث فشار حافظه و گیر کردن/تیک‌زدن نزدیک پایان
// آپلود می‌شد. با ۶۴KB/۶MB/۳۰۰۰ (هماهنگ با نسخه‌ی قدیمی‌تر و پایدار) صف زودتر و نرم‌تر خالی می‌شه.
const UPSTREAM_BUNDLE_TARGET_BYTES = 64 * 1024;
const UPSTREAM_QUEUE_MAX_BYTES = 6 * 1024 * 1024;
const UPSTREAM_QUEUE_MAX_ITEMS = 3000;
const DOWNSTREAM_GRAIN_BYTES = 32 * 1024;
const DOWNSTREAM_GRAIN_TAIL_THRESHOLD = 512;
const DOWNSTREAM_GRAIN_SILENT_MS = 1;
const DNS_CACHE_MAX_ENTRIES = 2048;
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();
const TLS_PORTS = new Set(["443", "2053", "2083", "2087", "2096", "8443"]);
// سقف تعداد کانکشن هم‌زمان روی این ایزوله. هر کانکشن می‌تونه تا چند مگابایت بافر آپلود/دانلود بگیره؛
// بدون سقف، یه موج ناگهانی کانکشن (مثلاً تست اسپید با چند stream موازی، یا حتی رفتار غیرعادی)
// می‌تونه حافظه‌ی ۱۲۸MB ایزوله رو پر کنه و کل Worker کرش کنه. این عدد شیر اطمینانه، نه چیزی که
// تو مصرف عادی (چند کاربر، چند دستگاه) بهش برسید.
const MAX_ISOLATE_CONNECTIONS = 300;
let CURRENT_ISOLATE_CONNECTIONS = 0;
// فاصله‌ی پاک‌سازی دوره‌ای Mapهای ردیابی ترافیک/کانکشن (GLOBAL_TRAFFIC_CACHE و بقیه). این Mapها
// کلیدشون username هست و در طول عمر ایزوله فقط اضافه می‌شن مگه یه‌جا صریحاً پاک بشن؛ این تابع
// دوره‌ای اون یوزرهایی که نه کانکشن فعال دارن نه ترافیک/ریکوئست کش‌شده، رو حذف می‌کنه.
const GLOBAL_MAP_SWEEP_INTERVAL = 30 * 1000;
let lastGlobalMapSweep = 0;
function sweepGlobalTrafficMaps() {
	const now = Date.now();
	if (now - lastGlobalMapSweep < GLOBAL_MAP_SWEEP_INTERVAL) return;
	lastGlobalMapSweep = now;
	for (const uname of GLOBAL_LAST_ACTIVE_WRITE.keys()) {
		const active = ACTIVE_CONNECTIONS_COUNT.get(uname) || 0;
		const cachedBytes = GLOBAL_TRAFFIC_CACHE.get(uname) || 0;
		const cachedReqs = USER_REQ_CACHE.get(uname) || 0;
		const staleFor = now - (GLOBAL_LAST_ACTIVE_WRITE.get(uname) || 0);
		if (active === 0 && cachedBytes === 0 && cachedReqs === 0 && staleFor > GLOBAL_MAP_SWEEP_INTERVAL) {
			GLOBAL_LAST_ACTIVE_WRITE.delete(uname);
			GLOBAL_LAST_DB_WRITE.delete(uname);
			GLOBAL_WRITE_LOCK.delete(uname);
			ACTIVE_CONNECTIONS_COUNT.delete(uname);
			GLOBAL_TRAFFIC_CACHE.delete(uname);
			USER_REQ_CACHE.delete(uname);
			GLOBAL_ACTIVE_IPS.delete(uname);
			GLOBAL_IP_WRITE_TS.delete(uname);
		}
	}
	for (const [k, ts] of GLOBAL_HB_CHECK.entries()) {
		if (now - ts > 600000) GLOBAL_HB_CHECK.delete(k);
	}
}
// ثبت/حذف آی‌پی کلاینت توی حافظه. untrackActiveIp تعداد کانکشن‌های باقی‌مونده‌ی همون آی‌پی رو برمی‌گردونه.
function trackActiveIp(uname, ip) {
	if (!uname || !ip) return;
	let m = GLOBAL_ACTIVE_IPS.get(uname);
	if (!m) { m = new Map(); GLOBAL_ACTIVE_IPS.set(uname, m); }
	m.set(ip, (m.get(ip) || 0) + 1);
}
function untrackActiveIp(uname, ip) {
	const m = GLOBAL_ACTIVE_IPS.get(uname);
	if (!m || !ip) return 0;
	const left = (m.get(ip) || 0) - 1;
	if (left <= 0) {
		m.delete(ip);
		if (m.size === 0) GLOBAL_ACTIVE_IPS.delete(uname);
		GLOBAL_HB_CHECK.delete(uname + "_hb_" + ip);
		return 0;
	}
	m.set(ip, left);
	return left;
}
// حذف آی‌پی از active_ips توی D1، با تأخیر ۸ ثانیه‌ای و فقط وقتی همون آی‌پی دیگه هیچ کانکشن زنده‌ای نداره.
// یعنی به‌جای N بار SELECT+UPDATE (یه بار برای هر کانکشن)، حداکثر یه بار برای هر آی‌پی بعد از آروم شدن اوضاع.
function scheduleIpRemoval(env, ctx, uname, uuid, ip) {
	if (!uname || !uuid || !ip || ip === "unknown") return;
	const key = uname + "|" + ip;
	if (PENDING_IP_REMOVALS.has(key)) return;
	PENDING_IP_REMOVALS.add(key);
	const task = (async () => {
		try {
			await new Promise((r) => setTimeout(r, 8000));
			const live = GLOBAL_ACTIVE_IPS.get(uname);
			if (live && (live.get(ip) || 0) > 0) return;
			const row = await env.DB.prepare("SELECT active_ips FROM users WHERE uuid = ?").bind(uuid).first();
			if (!row) return;
			let activeIps = {};
			try { activeIps = JSON.parse(row.active_ips || "{}"); } catch (e) {}
			if (!activeIps[ip]) return;
			delete activeIps[ip];
			await env.DB.prepare("UPDATE users SET active_ips = ? WHERE uuid = ?").bind(JSON.stringify(activeIps), uuid).run();
		} catch (e) {
			console.error("[scheduleIpRemoval] " + (e && e.message));
		} finally {
			PENDING_IP_REMOVALS.delete(key);
		}
	})();
	if (ctx) ctx.waitUntil(task);
}
function sha224Pure(message) {
	function rotateRight(n, x) { return (x >>> n) | (x << (32 - n)); }
	function choice(x, y, z) { return (x & y) ^ (~x & z); }
	function majority(x, y, z) { return (x & y) ^ (x & z) ^ (y & z); }
	function sigma0(x) { return rotateRight(2, x) ^ rotateRight(13, x) ^ rotateRight(22, x); }
	function sigma1(x) { return rotateRight(6, x) ^ rotateRight(11, x) ^ rotateRight(25, x); }
	function gamma0(x) { return rotateRight(7, x) ^ rotateRight(18, x) ^ (x >>> 3); }
	function gamma1(x) { return rotateRight(17, x) ^ rotateRight(19, x) ^ (x >>> 10); }
	const K = [
		0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
		0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
		0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
		0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
		0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
		0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
		0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
		0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
	];
	let H = [
		0xc1059ed8, 0x367cd507, 0x3070dd17, 0xf70e5939,
		0xffc00b31, 0x68581511, 0x64f98fa7, 0xbefa4fa4
	];
	const msgBytes = typeof message === 'string' ? new TextEncoder().encode(message) : message;
	const bitLen = msgBytes.length * 8;
	const newLen = (((msgBytes.length + 8) >> 6) + 1) << 6;
	const padded = new Uint8Array(newLen);
	padded.set(msgBytes);
	padded[msgBytes.length] = 0x80;
	const view = new DataView(padded.buffer);
	view.setUint32(newLen - 4, bitLen, false);
	const W = new Uint32Array(64);
	for (let i = 0; i < newLen; i += 64) {
		for (let t = 0; t < 16; t++) {
			W[t] = view.getUint32(i + t * 4, false);
		}
		for (let t = 16; t < 64; t++) {
			W[t] = (gamma1(W[t - 2]) + W[t - 7] + gamma0(W[t - 15]) + W[t - 16]) >>> 0;
		}
		let [a, b, c, d, e, f, g, h] = H;
		for (let t = 0; t < 64; t++) {
			const T1 = (h + sigma1(e) + choice(e, f, g) + K[t] + W[t]) >>> 0;
			const T2 = (sigma0(a) + majority(a, b, c)) >>> 0;
			h = g;
			g = f;
			f = e;
			e = (d + T1) >>> 0;
			d = c;
			c = b;
			b = a;
			a = (T1 + T2) >>> 0;
		}
		H[0] = (H[0] + a) >>> 0;
		H[1] = (H[1] + b) >>> 0;
		H[2] = (H[2] + c) >>> 0;
		H[3] = (H[3] + d) >>> 0;
		H[4] = (H[4] + e) >>> 0;
		H[5] = (H[5] + f) >>> 0;
		H[6] = (H[6] + g) >>> 0;
		H[7] = (H[7] + h) >>> 0;
	}
	return H.slice(0, 7).map(w => w.toString(16).padStart(8, '0')).join('');
}
function safeDecodeURI(value) {
	try {
		return decodeURIComponent(value);
	} catch (e) {
		return value;
	}
}
function getUserProtocols(user) {
	const t = String((user && user.connection_type) || "vl" + "e" + "ss").toLowerCase();
	const trojan = t.includes("trojan");
	const vless = t.includes("vl" + "e" + "ss") || !trojan;
	return { vless, trojan, ss: false };
}
function getUserPathKey(user) {
	const k = user && user.path_key ? String(user.path_key) : "";
	if (k) return k;
	return String(((user && user.uuid) || "").split("-")[4] || "default");
}
// خروجی finalmask (پارامتر fm) برای کلاینت: اگه Advanced Fragment دستی پر شده همون، وگرنه از طول/تاخیر فرگمنت ساده ساخته می‌شه
function buildFinalMaskJson(user, isTlsPort) {
	if (user && user.advanced_frag) return String(user.advanced_frag);
	if (isTlsPort && user && user.frag_len && user.frag_int) {
		return JSON.stringify({ tcp: [{ type: "fragment", settings: { packets: "tlshello", length: String(user.frag_len), delay: String(user.frag_int) } }] });
	}
	return "";
}
// ================= مدل اینباند / کاربر =================
// اینباند = تنظیمات اتصال (پروتکل، پورت، آی‌پی تمیز، فرگمنت، فینگرپرینت، پروکسی خروجی و ...)
// کاربر = هویت (uuid / رمز / path) + محدودیت‌ها + لیست اینباندهایی که می‌گیره
const LIVE_SOCKETS = new Set();
const CONN_VALID_CACHE = new Map();
const INBOUND_CACHE = new Map();
const INBOUND_CACHE_TTL = 8000;
const INBOUND_FIELDS = [
	"connection_type", "tls", "port", "ips", "fingerprint", "frag_len", "frag_int", "advanced_frag", "cipher_suites",
	"tls_mask", "ech_config", "block_porn", "block_ads", "user_ipv6_enabled", "enable_direct", "user_socks5",
	"user_proxy_iata", "auto_rotate_user_proxy",
];
const VALID_FINGERPRINTS = ["chrome", "firefox", "safari", "ios", "android", "edge", "360", "qq", "random", "randomized", "unsafe"];
// "*" = همه‌ی اینباندهای فعال، آرایه = فقط همون‌ها، خالی = هیچ‌کدوم
function parseAssignedInbounds(v) {
	if (v === "*" || v === true) return "*";
	if (!v) return [];
	try {
		const a = JSON.parse(v);
		if (Array.isArray(a)) return a.map((x) => Number(x)).filter((x) => Number.isFinite(x));
	} catch (e) {}
	return [];
}
function userHasInboundIds(v, id) {
	const a = parseAssignedInbounds(v);
	return a === "*" || a.includes(Number(id));
}
async function getCachedInbound(env, id) {
	const now = Date.now();
	const hit = INBOUND_CACHE.get(id);
	if (hit && now - hit.t < INBOUND_CACHE_TTL) return hit.v;
	const row = await env.DB.prepare("SELECT * FROM inbounds WHERE id = ?").bind(id).first();
	if (INBOUND_CACHE.size > 200) INBOUND_CACHE.clear();
	INBOUND_CACHE.set(id, { t: now, v: row || null });
	return row || null;
}
function applyInboundToUser(user, ib) {
	const eff = Object.assign({}, user);
	for (const f of INBOUND_FIELDS) eff[f] = ib[f];
	eff.user_proxy_ip = ib.user_proxy_ip || null;
	eff.__ibId = ib.id || 0;
	return eff;
}
// کاربرهای قدیمی که هنوز اینباند ندارن (مثلاً بکاپ قدیمی)، با تنظیمات خودشون کار می‌کنن
function legacyInboundFromUser(user) {
	const ib = { id: 0, name: user.username, user_proxy_ip: user.user_proxy_ip || null };
	for (const f of INBOUND_FIELDS) ib[f] = user[f];
	return ib;
}
async function listUserInbounds(env, user) {
	if (user.inbound_ids === null || user.inbound_ids === undefined) return [legacyInboundFromUser(user)];
	let rows = [];
	try {
		const r = await env.DB.prepare("SELECT * FROM inbounds WHERE is_active = 1 ORDER BY sort_order ASC, id ASC").all();
		rows = (r && r.results) || [];
	} catch (e) {}
	const assigned = parseAssignedInbounds(user.inbound_ids);
	let list = assigned === "*" ? rows : rows.filter((r) => assigned.includes(r.id));
	const max = parseInt(user.max_inbounds) || 0;
	if (max > 0) list = list.slice(0, max);
	return list;
}
// مسیر اتصال: /stream/<پیشوند>/<کلید کاربر>[/ib<شناسه اینباند>][/loc-N]
async function resolveInboundForConn(env, user, request) {
	let ibId = 0;
	try {
		const m = new URL(request.url).pathname.match(/\/ib(\d+)(?:\/|$)/);
		if (m) ibId = parseInt(m[1], 10) || 0;
	} catch (e) {}
	if (!ibId) {
		// کاربرهای جدید (که رمز دارن) فقط از مسیر اینباند وصل می‌شن؛ لینک قدیمیِ بدون /ib فقط برای کاربرهای مهاجرت‌شده کار می‌کنه
		if (user.password && user.inbound_ids !== null && user.inbound_ids !== undefined) return { eff: user, ibId: 0, denied: true };
		return { eff: user, ibId: 0, denied: false };
	}
	let ib = null;
	try {
		ib = await getCachedInbound(env, ibId);
	} catch (e) {}
	if (!ib || ib.is_active === 0) return { eff: user, ibId, denied: true };
	if (user.inbound_ids !== null && user.inbound_ids !== undefined && !userHasInboundIds(user.inbound_ids, ibId)) {
		return { eff: user, ibId, denied: true };
	}
	return { eff: applyInboundToUser(user, ib), ibId, denied: false };
}
function closeLive(pred) {
	for (const e of Array.from(LIVE_SOCKETS)) {
		let hit = false;
		try { hit = pred(e); } catch (x) {}
		if (hit) {
			LIVE_SOCKETS.delete(e);
			try { e.sock.close(); } catch (x) {}
		}
	}
}
// با تغییر uuid/path/رمز، غیرفعال‌شدن یا حذف کاربر، اتصال‌های زنده‌ی همین ایزوله فوراً بسته می‌شن
function revokeUserSessions(uuids, usernames) {
	USER_ROW_CACHE.clear();
	CONN_VALID_CACHE.clear();
	const us = new Set((uuids || []).filter(Boolean));
	const ns = new Set((usernames || []).filter(Boolean));
	closeLive((e) => us.has(e.id()) || ns.has(e.name()));
}
function revokeInboundSessions(ibIds) {
	INBOUND_CACHE.clear();
	CONN_VALID_CACHE.clear();
	const ids = new Set((ibIds || []).map((x) => Number(x)).filter((x) => x > 0));
	closeLive((e) => e.ib && ids.has(Number(e.ib)));
}
// ایزوله‌های دیگه از روی دیتابیس می‌فهمن: کاربر حذف/غیرفعال شده، uuid/path عوض شده، یا اینباند حذف/غیرفعاله → اتصال بسته بشه
async function isConnStillValid(env, uuid, pathKey, ibId) {
	const now = Date.now();
	let hit = CONN_VALID_CACHE.get(uuid);
	if (!hit || now - hit.t > 15000) {
		let row = null;
		try {
			row = await env.DB.prepare("SELECT uuid, path_key, inbound_ids, is_active FROM users WHERE uuid = ?").bind(uuid).first();
		} catch (e) {
			return true;
		}
		hit = { t: now, row: row || null };
		if (CONN_VALID_CACHE.size > 500) CONN_VALID_CACHE.clear();
		CONN_VALID_CACHE.set(uuid, hit);
	}
	if (!hit.row) return false;
	if (hit.row.is_active === 0) return false;
	if (pathKey && getUserPathKey(hit.row).toLowerCase() !== String(pathKey).toLowerCase()) return false;
	if (ibId) {
		if (hit.row.inbound_ids !== null && hit.row.inbound_ids !== undefined && !userHasInboundIds(hit.row.inbound_ids, ibId)) return false;
		try {
			const ib = await getCachedInbound(env, ibId);
			if (!ib || ib.is_active === 0) return false;
		} catch (e) {}
	}
	return true;
}
function normalizeInboundBody(b) {
	const v = {};
	const bad = (m) => ({ error: m });
	const flag = (x) => (x === true || x === 1 || x === "1" || x === "true" ? 1 : 0);
	if (b.name !== undefined) {
		const n = String(b.name || "").trim();
		if (!n || n.length > 40) return bad("نام اینباند باید بین ۱ تا ۴۰ کاراکتر باشد");
		v.name = n;
	}
	if (b.is_active !== undefined) v.is_active = flag(b.is_active);
	if (b.protocols !== undefined || b.connection_type !== undefined) {
		v.connection_type = normalizeConnectionType(b.protocols, b.connection_type, "vl" + "e" + "ss");
	}
	if (b.port !== undefined) {
		const ports = String(b.port || "").split(",").map((p) => p.trim()).filter((p) => p.length > 0);
		if (ports.length === 0) return bad("حداقل یک پورت لازمه");
		for (const p of ports) {
			if (!/^\d{1,5}$/.test(p) || parseInt(p, 10) < 1 || parseInt(p, 10) > 65535) return bad("پورت نامعتبر: " + p);
		}
		v.port = Array.from(new Set(ports)).join(",");
		v.tls = ports.some((p) => TLS_PORTS.has(p)) ? "on" : "off";
	}
	if (b.ips !== undefined) {
		const ips = String(b.ips || "").trim();
		if (ips.length > 30000) return bad("لیست آی‌پی خیلی بلنده");
		v.ips = ips || null;
	}
	if (b.fingerprint !== undefined) {
		const fp = String(b.fingerprint || "unsafe").trim().toLowerCase();
		if (!VALID_FINGERPRINTS.includes(fp)) return bad("فینگرپرینت نامعتبره");
		v.fingerprint = fp;
	}
	for (const f of ["frag_len", "frag_int"]) {
		if (b[f] === undefined) continue;
		const x = String(b[f] === null ? "" : b[f]).trim();
		if (x && !/^\d{1,5}(-\d{1,5})?$/.test(x)) return bad("مقدار " + f + " نامعتبره (مثل 200-3000)");
		v[f] = x;
	}
	if (b.advanced_frag !== undefined) {
		const x = String(b.advanced_frag === null ? "" : b.advanced_frag).trim();
		if (x) {
			if (x.length > 8000) return bad("Advanced Fragment خیلی بلنده");
			try { JSON.parse(x); } catch (e) { return bad("Advanced Fragment باید JSON معتبر باشه"); }
		}
		v.advanced_frag = x || null;
	}
	if (b.cipher_suites !== undefined) {
		const x = String(b.cipher_suites === null ? "" : b.cipher_suites).trim();
		if (x.length > 3000) return bad("Cipher Suites خیلی بلنده");
		v.cipher_suites = x || null;
	}
	if (b.tls_mask !== undefined) {
		const x = String(b.tls_mask === null ? "" : b.tls_mask).trim();
		if (x && !/^[A-Za-z0-9.-]{1,253}$/.test(x)) return bad("TLS Mask باید یه دامنه معتبر باشه");
		v.tls_mask = x || null;
	}
	if (b.ech_config !== undefined) {
		const x = String(b.ech_config === null ? "" : b.ech_config).trim();
		if (x && (x.length > 300 || /[\s"'<>\\]/.test(x))) return bad("ECH نامعتبره");
		v.ech_config = x || null;
	}
	for (const f of ["block_porn", "block_ads", "user_ipv6_enabled", "enable_direct", "auto_rotate_user_proxy", "auto_rotate_ip"]) {
		if (b[f] !== undefined) v[f] = flag(b[f]);
	}
	if (b.user_socks5 !== undefined) {
		const x = String(b.user_socks5 === null ? "" : b.user_socks5).trim();
		if (x.length > 20000) return bad("لیست پروکسی خیلی بلنده");
		v.user_socks5 = x || null;
	}
	if (b.user_proxy_iata !== undefined) {
		const x = String(b.user_proxy_iata === null ? "" : b.user_proxy_iata).trim();
		if (x && !/^[A-Za-z]{1,8}$/.test(x)) return bad("کد کشور نامعتبره");
		v.user_proxy_iata = x || null;
	}
	if (b.rotate_time !== undefined) v.rotate_time = Math.max(0, parseInt(b.rotate_time, 10) || 0);
	if (b.ip_operator !== undefined) v.ip_operator = String(b.ip_operator || "all").slice(0, 60);
	if (b.ip_count !== undefined) v.ip_count = Math.min(500, Math.max(1, parseInt(b.ip_count, 10) || 15));
	if (b.sort_order !== undefined) v.sort_order = parseInt(b.sort_order, 10) || 0;
	return { v };
}
function normalizeConnectionType(protocols, connectionType, fallback) {
	let list = [];
	if (Array.isArray(protocols)) list = protocols;
	else if (typeof connectionType === "string" && connectionType) list = connectionType.split(",");
	const allowed = ["vl" + "e" + "ss", "trojan"];
	const out = [];
	for (const p of list) {
		const k = String(p || "").trim().toLowerCase();
		if (allowed.includes(k) && !out.includes(k)) out.push(k);
	}
	return out.length > 0 ? out.join(",") : fallback;
}
async function readJsonBody(request) {
	try {
		const body = await request.json();
		return body && typeof body === "object" ? body : {};
	} catch (e) {
		return {};
	}
}
async function fetchWithFallback(path, options = {}) {
	// لیست آی‌پی‌ها از مخزن جدید گرفته می‌شه؛ بقیه‌ی فایل‌ها مثل قبل
	const isIpsList = path === "ips.txt";
	const primaryUrl = isIpsList ? "https://raw.githubusercontent.com/Alireza58310/old-new/refs/heads/main/zeus-now/zeus/ips.txt" : `https://raw.githubusercontent.com/Alireza58310/old-new/refs/heads/main/zeus-now/zeus/${path}`;
	const fallbackUrl = isIpsList ? "https://raw.githubusercontent.com/Alireza58310/old-new/refs/heads/main/zeus-now/zeus/ips.txt" : primaryUrl;
	try {
		const res = await fetch(primaryUrl, options);
		if (res.ok) return res;
	} catch (e) {}
	return await fetch(fallbackUrl, options);
}
async function fetchWithFallbackVIP(path, options = {}) {
	const primaryUrl = `https://hoplimaaaaaaaaait.shop/${path}`;
	const fallbackUrl = `https://raw.githubusercontent.com/panel-zeuaaaaaaas/Z-E-aU-aaaaaS/main/${path}`;
	try {
		const res = await fetch(primaryUrl, options);
		if (res.ok) return res;
	} catch (e) {}
	return await fetch(fallbackUrl, options);
}
let localLastAutoResetCheck = 0;
async function checkAutoResets(env, ctx) {
	const now = Date.now();
	if (now - localLastAutoResetCheck < 3600000) return;
	try {
		const cache = caches.default;
		const cacheReq = new Request("https://internal.alis/auto_reset");
		if (await cache.match(cacheReq)) return;
		const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'last_auto_reset_check'").first();
		const dbLastCheck = row ? parseInt(row.value) || 0 : 0;
		if (now - dbLastCheck < 3600000) {
			localLastAutoResetCheck = dbLastCheck;
			const ttl = Math.floor((3600000 - (now - dbLastCheck)) / 1000);
			if (ttl > 0 && ctx) ctx.waitUntil(cache.put(cacheReq, new Response("1", { headers: { "Cache-Control": `max-age=${ttl}` } })));
			return;
		}
		await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('last_auto_reset_check', ?)").bind(String(now)).run();
		localLastAutoResetCheck = now;
		if (ctx) ctx.waitUntil(cache.put(cacheReq, new Response("1", { headers: { "Cache-Control": "max-age=3600" } })));
		const todayUtc = Math.floor(now / 86400000) * 86400000;
		await env.DB.prepare(`UPDATE users SET used_gb = 0, is_active = 1, last_reset_vol_time = ? WHERE auto_reset_vol_days > 0 AND ? >= (last_reset_vol_time + (auto_reset_vol_days * 86400000))`).bind(todayUtc, todayUtc).run();
		await env.DB.prepare(`UPDATE users SET used_req = 0, is_active = 1, last_reset_req_time = ? WHERE auto_reset_req_days > 0 AND ? >= (last_reset_req_time + (auto_reset_req_days * 86400000))`).bind(todayUtc, todayUtc).run();
	} catch (e) {}
}
let localLastIpRotateCheck = 0;
async function checkAutoRotates(env, ctx) {
	const now = Date.now();
	if (now - localLastIpRotateCheck < 60000) return;
	try {
		const cache = caches.default;
		const cacheReq = new Request("https://internal.alis/auto_rotate");
		if (await cache.match(cacheReq)) return;
		const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'last_ip_rotate_check'").first();
		const dbLastCheck = row ? parseInt(row.value) || 0 : 0;
		if (now - dbLastCheck < 60000) {
			localLastIpRotateCheck = dbLastCheck;
			const ttl = Math.floor((60000 - (now - dbLastCheck)) / 1000);
			if (ttl > 0 && ctx) ctx.waitUntil(cache.put(cacheReq, new Response("1", { headers: { "Cache-Control": `max-age=${ttl}` } })));
			return;
		}
		await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('last_ip_rotate_check', ?)").bind(String(now)).run();
		localLastIpRotateCheck = now;
		if (ctx) ctx.waitUntil(cache.put(cacheReq, new Response("1", { headers: { "Cache-Control": "max-age=60" } })));
		const { results: usersToRotate } = await env.DB.prepare("SELECT * FROM inbounds WHERE is_active = 1 AND auto_rotate_ip = 1 AND ? >= (last_rotate_time + (rotate_time * 60000))").bind(now).all();
		if (!usersToRotate || usersToRotate.length === 0) return;
		const res = await fetchWithFallback("ips.txt");
		if (!res.ok) return;
		const text = await res.text();
		const blocks = text.split("----------");
		let cachedIpsData = {};
		blocks.forEach((block) => {
			const lines = block
				.trim()
				.split("\n")
				.map((l) => l.trim())
				.filter((l) => l.length > 0);
			if (lines.length === 0) return;
			let opName = "Unknown";
			const ips = [];
			lines.forEach((line) => {
				if (line.includes("#")) opName = line.split("#")[1].trim();
				else if (!line.startsWith("[source")) ips.push(line);
			});
			if (ips.length > 0) cachedIpsData[opName] = ips;
		});
		const stmts = [];
		for (const u of usersToRotate) {
			let availableIps = [];
			if (u.ip_operator === "all") {
				Object.values(cachedIpsData).forEach((ips) => (availableIps = availableIps.concat(ips)));
			} else {
				availableIps = cachedIpsData[u.ip_operator] || [];
			}
			availableIps = [...new Set(availableIps)];
			let count = u.ip_count || 20;
			let selectedIps = [];
			if (count >= availableIps.length) {
				selectedIps = availableIps;
			} else {
				const shuffled = availableIps.slice();
				for (let i = shuffled.length - 1; i > 0; i--) {
					const j = Math.floor(Math.random() * (i + 1));
					[shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
				}
				selectedIps = shuffled.slice(0, count);
			}
			if (selectedIps.length > 0) {
				stmts.push(env.DB.prepare("UPDATE inbounds SET ips = ?, last_rotate_time = ? WHERE id = ?").bind(selectedIps.join("\n"), now, u.id));
			}
		}
		if (stmts.length > 0) {
			const batchSize = 50;
			for (let i = 0; i < stmts.length; i += batchSize) {
				await env.DB.batch(stmts.slice(i, i + batchSize));
			}
		}
	} catch (e) {}
}
let cachedVipCountries = [];
let lastVipCountriesFetch = 0;
async function replaceBrokenProxy(username, env, oldProxy, ibId = 0) {
	try {
		if (GLOBAL_WRITE_LOCK.get(username + "_proxy_rotate" + ibId)) return;
		GLOBAL_WRITE_LOCK.set(username + "_proxy_rotate" + ibId, true);
		const user = ibId ? await env.DB.prepare("SELECT id, user_socks5, auto_rotate_user_proxy FROM inbounds WHERE id = ?").bind(ibId).first() : await env.DB.prepare("SELECT id, user_socks5, auto_rotate_user_proxy FROM users WHERE username = ?").bind(username).first();
		if (!user || user.auto_rotate_user_proxy !== 1 || !user.user_socks5) {
			GLOBAL_WRITE_LOCK.delete(username + "_proxy_rotate" + ibId);
			return;
		}
		let proxyList = [];
		let isArrayMode = false;
		try {
			if (user.user_socks5.trim().startsWith("[")) {
				proxyList = JSON.parse(user.user_socks5);
				isArrayMode = true;
			} else {
				proxyList = [user.user_socks5];
			}
		} catch (e) {
			proxyList = [user.user_socks5];
		}
		let matchIndex = -1;
		for (let i = 0; i < proxyList.length; i++) {
			let itemStr = typeof proxyList[i] === "object" && proxyList[i] !== null ? proxyList[i].proxy : proxyList[i];
			if (itemStr === oldProxy) {
				matchIndex = i;
				break;
			}
		}
		if (matchIndex === -1) {
			GLOBAL_WRITE_LOCK.delete(username + "_proxy_rotate" + ibId);
			return;
		}
		let countryCode = typeof proxyList[matchIndex] === "object" && proxyList[matchIndex] !== null && proxyList[matchIndex].country ? proxyList[matchIndex].country : "all";
		try {
			const payload = new TextEncoder().encode("GET /json/?fields=countryCode HTTP/1.1\r\nHost: ip-api.com\r\nConnection: close\r\n\r\n");
			const s = await connectProxy(oldProxy, "ip-api.com", 80, payload);
			const reader = s.readable.getReader();
			let resStr = "";
			const dec = new TextDecoder();
			const timeoutId = setTimeout(() => {
				try {
					s.close();
				} catch (e) {}
			}, 2000);
			try {
				while (true) {
					const res = await reader.read();
					if (res.done || !res.value) break;
					resStr += dec.decode(res.value, { stream: true });
					if (resStr.includes("countryCode")) break;
				}
			} finally {
				clearTimeout(timeoutId);
				try {
					s.close();
				} catch (e) {}
			}
			const jsonMatch = resStr.match(/\x7B[^\x7D]*"countryCode"\s*:\s*"([^"]+)"[^\x7D]*\x7D/);
			if (jsonMatch && jsonMatch[1]) countryCode = jsonMatch[1];
		} catch (e) {}
		if (countryCode === "all") {
			try {
				let remain = oldProxy.replace(/^(socks4|socks5|socks|http|https):\/\//i, "");
				if (remain.includes("@")) remain = remain.substring(remain.lastIndexOf("@") + 1);
				if (remain.startsWith("[")) remain = remain.substring(1, remain.indexOf("]"));
				else if (remain.includes(":")) remain = remain.substring(0, remain.lastIndexOf(":"));
				const geoRes = await fetch(`http://ip-api.com/json/${remain}?fields=countryCode`);
				const geoData = await geoRes.json();
				if (geoData && geoData.countryCode) countryCode = geoData.countryCode;
			} catch (e) {}
		}
		let newProxy = null;
		const upperCountry = countryCode.toUpperCase();
		const sources = [];
		const isOldProxyVIP = oldProxy.includes("@");
		if (cachedVipCountries.length === 0 || Date.now() - lastVipCountriesFetch > 3600000) {
			try {
				const ghRes = await fetchWithFallbackVIP("vip-list", {
					headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36" },
				});
				if (ghRes.ok) {
					const files = await ghRes.json();
					cachedVipCountries = files.filter((f) => f.name.endsWith(".txt")).map((f) => f.name.replace(".txt", "").toUpperCase());
					lastVipCountriesFetch = Date.now();
				}
			} catch (e) {}
		}
		let fallbackVIPs = cachedVipCountries.length > 0 ? [...cachedVipCountries] : ["DE", "US", "GB", "NL", "FR", "TR"];
		for (let i = fallbackVIPs.length - 1; i > 0; i--) {
			const j = Math.floor(Math.random() * (i + 1));
			[fallbackVIPs[i], fallbackVIPs[j]] = [fallbackVIPs[j], fallbackVIPs[i]];
		}
		if (upperCountry !== "ALL" && upperCountry !== "UN") {
			sources.push({ url: `proxy_vip/${upperCountry}.txt`, type: "repo" });
		}
		for (const fc of fallbackVIPs) {
			if (fc !== upperCountry) {
				sources.push({ url: `proxy_vip/${fc}.txt`, type: "repo" });
			}
		}
		if (!isOldProxyVIP) {
			if (upperCountry !== "ALL" && upperCountry !== "UN") {
				sources.push({ url: `proxy/${upperCountry}.txt`, type: "repo" });
			}
			sources.push({ url: `proxy/ALL.txt`, type: "repo" });
		}
		for (const src of sources) {
			try {
				const res = src.url.startsWith("proxy_vip/") ? await fetchWithFallbackVIP(src.url) : await fetchWithFallback(src.url);
				if (!res.ok) continue;
				const text = await res.text();
				const lines = text
					.split("\n")
					.map((l) => l.trim())
					.filter((l) => l.length > 5);
				if (lines.length > 0) {
					for (let i = lines.length - 1; i > 0; i--) {
						const j = Math.floor(Math.random() * (i + 1));
						[lines[i], lines[j]] = [lines[j], lines[i]];
					}
					const testBatch = lines.slice(0, 3).flatMap((line) => {
						if (line.match(/^(socks4|socks5|socks|http|https|tg):\/\//i) || line.includes("t.me/socks")) {
							return [line];
						}
						if (src.type === "socks5") return [`socks5://${line}`];
						if (src.type === "http") return [`http://${line}`];
						return [`socks5://${line}`, `http://${line}`];
					});
					try {
						newProxy = await Promise.any(
							testBatch.map((p) => {
								return new Promise(async (resolve, reject) => {
									let sock = null;
									const timeoutId = setTimeout(() => {
										try {
											sock && sock.close();
										} catch (e) {}
										reject(new Error("timeout"));
									}, 3000);
									try {
										const payload = TEXT_ENCODER.encode("GET / HTTP/1.1\r\nHost: 1.1.1.1\r\nConnection: close\r\n\r\n");
										sock = await connectProxy(p, "1.1.1.1", 80, payload);
										const reader = sock.readable.getReader();
										const res = await reader.read();
										clearTimeout(timeoutId);
										try {
											sock.close();
										} catch (e) {}
										if (res.done || !res.value) reject(new Error("empty"));
										else resolve(p);
									} catch (e) {
										clearTimeout(timeoutId);
										try {
											sock && sock.close();
										} catch (err) {}
										reject(e);
									}
								});
							}),
						);
					} catch (e) {
						continue;
					}
					if (newProxy) {
						break;
					}
				}
			} catch (e) {}
		}
		if (newProxy) {
			let finalProxyVal = newProxy;
			if (isArrayMode) {
				if (typeof proxyList[matchIndex] === "object" && proxyList[matchIndex] !== null) {
					proxyList[matchIndex].proxy = newProxy;
				} else {
					proxyList[matchIndex] = newProxy;
				}
				finalProxyVal = JSON.stringify(proxyList);
			}
			await env.DB.prepare(ibId ? "UPDATE inbounds SET user_socks5 = ? WHERE id = ?" : "UPDATE users SET user_socks5 = ? WHERE id = ?").bind(finalProxyVal, user.id).run();
			if (ibId) INBOUND_CACHE.clear();
		}
	} catch (e) {
	} finally {
		GLOBAL_WRITE_LOCK.delete(username + "_proxy_rotate" + ibId);
	}
}
export default {
	async fetch(request, env, ctx) {
		if (!env.DB) {
			return new Response("Database binding 'DB' is missing in Cloudflare Workers settings.", { status: 500 });
		}
		try {
			try {
				await DbService.ensureSchema(env.DB);
			} catch (e) {}
			trackRequest(env, ctx);
			sweepGlobalTrafficMaps();
			if (schemaEnsured) {
				ctx.waitUntil(checkAutoResets(env, ctx));
				ctx.waitUntil(checkAutoRotates(env, ctx));
			}
			const url = new URL(request.url);
			if (Router.isWebSocketUpgrade(request)) {
				return await Router.handleWebSocket(request, env, ctx);
			}
			if (Router.isSubscriptionPath(url.pathname)) {
				return await Router.handleSubscription(url, env);
			}
			if (url.pathname === "/icon.svg" || url.pathname === "/favicon.ico" || url.pathname === "/icon.png" || url.pathname === "/apple-touch-icon.png") {
				return new Response(ALIS_ICON_SVG, {
					headers: { "Content-Type": "image/svg+xml; charset=utf-8", "Cache-Control": "public, max-age=604800, immutable" },
				});
			}
			if (url.pathname === "/manifest.json") {
				return new Response(PWA_MANIFEST, {
					headers: { "Content-Type": "application/manifest+json; charset=utf-8", "Cache-Control": "public, max-age=86400" },
				});
			}
			if (url.pathname === "/sw.js") {
				return new Response(PWA_SERVICE_WORKER, {
					headers: { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-cache" },
				});
			}
			if (url.pathname === "/locations") {
				return await Router.handleLocations();
			}
			if (url.pathname.startsWith("/api/")) {
				return await Router.handleApi(request, url, env, ctx);
			}
			if (url.pathname === "/panel" || url.pathname === "/login") {
				return await Router.handlePanel(request, env);
			}
			if (url.pathname.startsWith("/status/")) {
				return await Router.handleUserStatus(url, env);
			}
			return new Response(HTML_TEMPLATES.nginx, {
				headers: { "Content-Type": "text/html; charset=utf-8" },
			});
		} catch (err) {
			return new Response("Internal Server Error", { status: 500 });
		}
	},
};
/*
[1.
*/
const Router = {
	isWebSocketUpgrade(request) {
		const upgradeHeader = (request.headers.get("Upgrade") || "").toLowerCase();
		return upgradeHeader === "websocket";
	},
	isSubscriptionPath(pathname) {
		return pathname.startsWith("/sub/") || pathname.startsWith("/feed/") || pathname.startsWith("/singbox/");
	},
	async handleLocations() {
		try {
			const response = await fetch("https://speed.cloudflare.com/locations", {
				headers: { Referer: "https://speed.cloudflare.com/" },
			});
			const data = await response.json();
			return new Response(JSON.stringify(data), {
				headers: { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*" },
			});
		} catch (e) {
			return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: { "Content-Type": "application/json" } });
		}
	},
	async handleWebSocket(request, env, ctx) {
		try {
			let proxyIP = "";
			try {
				const nowPx = Date.now();
				if (nowPx - PROXY_IP_CACHE.t < 20000) {
					proxyIP = PROXY_IP_CACHE.v;
				} else {
					const proxyRow = await env.DB.prepare("SELECT value FROM settings WHERE key = 'proxy_ip'").first();
					proxyIP = proxyRow && proxyRow.value ? proxyRow.value : "";
					PROXY_IP_CACHE = { t: nowPx, v: proxyIP, p: null };
				}
			} catch (e) {}
			const storedData = { proxy_ip: proxyIP };
			return handlevIees(env, storedData, ctx, request);
		} catch (e) {
			return new Response("Internal Server Error", { status: 500 });
		}
	},
	async handleSubscription(url, env) {
		const isSingbox = url.pathname.startsWith("/singbox/");
		const isSubPath = url.pathname.startsWith("/sub/");
		const offset = isSingbox ? 9 : isSubPath ? 5 : 6;
		let subUser = safeDecodeURI(url.pathname.slice(offset));
		const host = url.hostname;
		try {
			const user = await env.DB.prepare("SELECT * FROM users WHERE username = ? COLLATE NOCASE OR uuid = ? OR sub_token = ?").bind(subUser, subUser, subUser).first();
			if (!user) {
				return new Response("Not Found", { status: 404 });
			}
			try {
				await env.DB.prepare("UPDATE users SET used_req = used_req + 1 WHERE username = ?").bind(user.username).run();
			} catch (e) {}
			const inbounds = await listUserInbounds(env, user);
			if (isSingbox) {
				return await SubscriptionService.generateSingbox(user, host, inbounds);
			}
			let globalIata = "";
			try {
				const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'proxy_location_country'").first();
				if (row && row.value) globalIata = row.value;
			} catch (e) {}
			return await SubscriptionService.generateText(user, host, globalIata, inbounds);
		} catch (err) {
			return new Response("Error building config: " + err.message, { status: 500 });
		}
	},
	async handlePanel(request, env) {
		const hasPassword = await DbService.getPanelPassword(env.DB);
		if (!hasPassword) {
			return new Response(HTML_TEMPLATES.setup, {
				headers: { "Content-Type": "text/html; charset=utf-8" },
			});
		}
		const authorized = await DbService.verifyApiAuth(request, env);
		if (!authorized) {
			return new Response(HTML_TEMPLATES.login, {
				headers: { "Content-Type": "text/html; charset=utf-8" },
			});
		}
		return new Response(HTML_TEMPLATES.panel, {
			headers: {
				"Content-Type": "text/html; charset=utf-8",
				"Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
				Pragma: "no-cache",
				Expires: "0",
			},
		});
	},
	async handleUserStatus(url, env) {
		const username = safeDecodeURI(url.pathname.slice(8));
		if (!username) {
			return new Response("Username is required", { status: 400 });
		}
		try {
			const user = await env.DB.prepare("SELECT * FROM users WHERE username = ? COLLATE NOCASE OR uuid = ? OR sub_token = ?").bind(username, username, username).first();
			if (!user) {
				return new Response("User not found", { status: 404 });
			}
			let globalProxyIata = "";
			try {
				const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'proxy_location_country'").first();
				if (row && row.value) globalProxyIata = row.value;
			} catch (e) {}
			const inbounds = await listUserInbounds(env, user);
			const links = await SubscriptionService.collectLinks(user, url.hostname, globalProxyIata, inbounds);
			const first = inbounds[0] || {};
			const userJson = JSON.stringify({
				username: user.username,
				uuid: user.uuid,
				path_key: user.path_key || null,
				sub_token: user.sub_token || null,
				limit_gb: user.limit_gb,
				expiry_days: user.expiry_days,
				used_gb: (user.used_gb || 0) + ((GLOBAL_TRAFFIC_CACHE.get(user.username) || 0) / (1024 * 1024 * 1024)),
				limit_req: user.limit_req,
				used_req: (user.used_req || 0) + (USER_REQ_CACHE.get(user.username) || 0),
				is_active: user.is_active,
				online_count: Math.max((GLOBAL_ACTIVE_IPS.get(user.username) || new Map()).size, getActiveIpCount(user.active_ips)),
				ip_limit: user.ip_limit,
				created_at: user.created_at,
				first_connection_time: user.first_connection_time || null,
				user_proxy_iata: first.user_proxy_iata || null,
				user_socks5: first.user_socks5 || null,
				user_proxy_ip: first.user_proxy_ip || null,
				global_proxy_iata: globalProxyIata,
				inbound_names: inbounds.map((i) => i.name),
				links,
			});
			const html = HTML_TEMPLATES.status.replace("/* {{USER_DATA_PLACEHOLDER}} */", () => `window.statusUser = ${userJson.replace(/</g, "\\u003c")};`);
			return new Response(html, {
				headers: { "Content-Type": "text/html; charset=utf-8" },
			});
		} catch (err) {
			return new Response("Error: " + err.message, { status: 500 });
		}
	},
	async handleApi(request, url, env, ctx) {
		if (request.method !== "GET" && request.method !== "HEAD") invalidateHotCaches();
		const hasPassword = await DbService.getPanelPassword(env.DB);
		if (url.pathname === "/api/setup-password" && request.method === "POST") {
			if (hasPassword) {
				return new Response(JSON.stringify({ error: "رمز عبور از قبل تعریف شده است" }), {
					status: 400,
					headers: { "Content-Type": "application/json; charset=utf-8" },
				});
			}
			const { password } = await readJsonBody(request);
			const cleanPassword = (password || "").trim();
			if (!cleanPassword || cleanPassword.length < 4) {
				return new Response(JSON.stringify({ error: "رمز عبور باید حداقل ۴ کاراکتر باشد" }), {
					status: 400,
					headers: { "Content-Type": "application/json; charset=utf-8" },
				});
			}
			const hashed = await DbService.sha256(cleanPassword);
			await DbService.setPanelPassword(env.DB, hashed);
			LOGIN_ATTEMPTS.clear();
			return new Response(JSON.stringify({ success: true }), {
				headers: {
					"Content-Type": "application/json; charset=utf-8",
					"Set-Cookie": "panel_session=" + hashed + "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=31536000",
				},
			});
		}
		if (url.pathname === "/api/login" && request.method === "POST") {
			const clientIP = request.headers.get("CF-Connecting-IP") || "unknown";
			const now = Date.now();
			if (LOGIN_ATTEMPTS.size > 256) {
				for (const [ip, rec] of LOGIN_ATTEMPTS) {
					if (now - rec.lastAttempt > 900000) LOGIN_ATTEMPTS.delete(ip);
				}
			}
			const attemptRecord = LOGIN_ATTEMPTS.get(clientIP) || { count: 0, lastAttempt: 0 };
			if (attemptRecord.count >= 15 && now - attemptRecord.lastAttempt < 900000) {
				const remaining = Math.ceil((900000 - (now - attemptRecord.lastAttempt)) / 60000);
				return new Response(JSON.stringify({ error: `دسترسی شما مسدود شد. لطفاً ${remaining} دقیقه دیگر تلاش کنید.` }), {
					status: 429,
					headers: { "Content-Type": "application/json; charset=utf-8" },
				});
			}
			const { password } = await readJsonBody(request);
			const cleanPassword = (password || "").trim();
			const hashedInput = await DbService.sha256(cleanPassword);
			const storedHash = await DbService.getPanelPassword(env.DB, true);
			let isValid = false;
			if (storedHash === hashedInput) {
				isValid = true;
			} else {
				const oldHashedInput = await DbService.oldSha256(cleanPassword);
				if (storedHash === oldHashedInput) {
					isValid = true;
					await DbService.setPanelPassword(env.DB, hashedInput);
				}
			}
			if (isValid) {
				LOGIN_ATTEMPTS.delete(clientIP);
				return new Response(JSON.stringify({ success: true }), {
					headers: {
						"Content-Type": "application/json; charset=utf-8",
						"Set-Cookie": "panel_session=" + hashedInput + "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=31536000",
					},
				});
			} else {
				attemptRecord.count = now - attemptRecord.lastAttempt > 900000 ? 1 : attemptRecord.count + 1;
				attemptRecord.lastAttempt = now;
				LOGIN_ATTEMPTS.set(clientIP, attemptRecord);
				return new Response(JSON.stringify({ error: `رمز عبور اشتباه است (تلاش‌های باقی‌مانده: ${15 - attemptRecord.count})` }), {
					status: 401,
					headers: { "Content-Type": "application/json; charset=utf-8" },
				});
			}
		}
		if (url.pathname === "/api/logout" && request.method === "POST") {
			return new Response(JSON.stringify({ success: true }), {
				headers: {
					"Content-Type": "application/json; charset=utf-8",
					"Set-Cookie": "panel_session=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax",
				},
			});
		}
		if (url.pathname === "/api/recover" && request.method === "POST") {
			const { api_token } = await readJsonBody(request);
			if (!api_token) {
				return new Response(JSON.stringify({ error: "Token is required" }), {
					status: 400,
					headers: { "Content-Type": "application/json; charset=utf-8" },
				});
			}
			try {
				const cfRes = await fetch("https://api.cloudflare.com/client/v4/user/tokens/verify", {
					headers: { Authorization: "Bearer " + api_token },
				});
				const cfData = await cfRes.json();
				if (!cfRes.ok || !cfData.success) {
					return new Response(JSON.stringify({ error: "Invalid or expired Cloudflare token" }), {
						status: 401,
						headers: { "Content-Type": "application/json; charset=utf-8" },
					});
				}
				const host = url.hostname;
				let isAuthorized = false;
				if (host.endsWith(".workers.dev")) {
					const parts = host.split(".");
					const targetSubdomain = parts[parts.length - 3];
					const accountsRes = await fetch("https://api.cloudflare.com/client/v4/accounts", {
						headers: { Authorization: "Bearer " + api_token },
					});
					const accountsData = await accountsRes.json();
					if (accountsData.success && accountsData.result) {
						for (const acc of accountsData.result) {
							const subRes = await fetch(`https://api.cloudflare.com/client/v4/accounts/${acc.id}/workers/subdomain`, {
								headers: { Authorization: "Bearer " + api_token },
							});
							const subData = await subRes.json();
							if (subData.success && subData.result && subData.result.subdomain === targetSubdomain) {
								isAuthorized = true;
								break;
							}
						}
					}
				} else {
					const zonesRes = await fetch("https://api.cloudflare.com/client/v4/zones", {
						headers: { Authorization: "Bearer " + api_token },
					});
					const zonesData = await zonesRes.json();
					if (zonesData.success && zonesData.result) {
						for (const zone of zonesData.result) {
							if (host === zone.name || host.endsWith("." + zone.name)) {
								isAuthorized = true;
								break;
							}
						}
					}
				}
				if (!isAuthorized) {
					return new Response(JSON.stringify({ error: "این توکن متعلق به صاحب پـنـل نیست (ای کــثـــکـــش)" }), {
						status: 403,
						headers: { "Content-Type": "application/json; charset=utf-8" },
					});
				}
				await env.DB.prepare("DELETE FROM settings WHERE key = 'panel_password'").run();
				cachedPanelPassword = null;
				LOGIN_ATTEMPTS.clear();
				return new Response(JSON.stringify({ success: true }), {
					headers: { "Content-Type": "application/json; charset=utf-8" },
				});
			} catch (err) {
				return new Response(JSON.stringify({ error: "Cloudflare API connection error" }), {
					status: 500,
					headers: { "Content-Type": "application/json; charset=utf-8" },
				});
			}
		}
		const authorized = await DbService.verifyApiAuth(request, env);
		if (!authorized && url.pathname !== "/api/test-proxy") {
			return new Response(JSON.stringify({ error: "Unauthorized" }), {
				status: 401,
				headers: { "Content-Type": "application/json; charset=utf-8" },
			});
		}
		if (url.pathname === "/api/auto-update-setup" && request.method === "POST") {
			const body = await readJsonBody(request);
			if (body.action === "check") {
				const dbTokenRow = await env.DB.prepare("SELECT value FROM settings WHERE key = 'cf_token'").first();
				const hasToken = !!env.CF_API_TOKEN || !!(dbTokenRow && dbTokenRow.value);
				const autoUpdateRow = await env.DB.prepare("SELECT value FROM settings WHERE key = 'auto_update'").first();
				const isAutoUpdateEnabled = autoUpdateRow ? autoUpdateRow.value === "1" : false;
				return new Response(JSON.stringify({ has_token: hasToken, auto_update: isAutoUpdateEnabled }), { headers: { "Content-Type": "application/json" } });
			}
			if (body.action === "enable") {
				const dbTokenRow = await env.DB.prepare("SELECT value FROM settings WHERE key = 'cf_token'").first();
				let token = body.token || env.CF_API_TOKEN || (dbTokenRow ? dbTokenRow.value : null);
				if (!token) return new Response(JSON.stringify({ error: "TOKEN_MISSING" }), { status: 400, headers: { "Content-Type": "application/json" } });
				try {
					const cfRes = await fetch("https://api.cloudflare.com/client/v4/user/tokens/verify", {
						headers: { Authorization: "Bearer " + token },
					});
					const cfData = await cfRes.json();
					if (!cfRes.ok || !cfData.success) {
						return new Response(JSON.stringify({ error: "INVALID_TOKEN" }), { status: 400, headers: { "Content-Type": "application/json" } });
					}
					await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('cf_token', ?)").bind(token).run();
					await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('auto_update', '1')").run();
					return new Response(JSON.stringify({ success: true }), { headers: { "Content-Type": "application/json" } });
				} catch (e) {
					return new Response(JSON.stringify({ error: "خطا در بررسی توکن با کلودفلر" }), { status: 500, headers: { "Content-Type": "application/json" } });
				}
			}
			if (body.action === "disable") {
				await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('auto_update', '0')").run();
				return new Response(JSON.stringify({ success: true }), { headers: { "Content-Type": "application/json" } });
			}
		}
		if (url.pathname === "/api/restart-core" && request.method === "POST") {
			try {
				GLOBAL_TRAFFIC_CACHE.clear();
				ACTIVE_CONNECTIONS_COUNT.clear();
				GLOBAL_LAST_ACTIVE_WRITE.clear();
				GLOBAL_LAST_DB_WRITE.clear();
				GLOBAL_WRITE_LOCK.clear();
				DNS_CACHE.clear();
				USER_REQ_CACHE.clear();
				GLOBAL_ACTIVE_IPS.clear();
				GLOBAL_HB_CHECK.clear();
				GLOBAL_IP_WRITE_TS.clear();
				return new Response(JSON.stringify({ success: true }), { headers: { "Content-Type": "application/json" } });
			} catch (err) {
				return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: { "Content-Type": "application/json" } });
			}
		}
		if (url.pathname === "/api/update-panel" && request.method === "POST") {
			const body = await request.json().catch(() => ({}));
			const dbTokenRow = await env.DB.prepare("SELECT value FROM settings WHERE key = 'cf_token'").first();
			let currentToken = env.CF_API_TOKEN || (dbTokenRow ? dbTokenRow.value : null) || body.cf_token || null;
			let currentAccountId = env.CF_ACCOUNT_ID;
			if (!currentToken) {
				return new Response(JSON.stringify({ error: "TOKEN_REQUIRED" }), { status: 400, headers: { "Content-Type": "application/json" } });
			}
			try {
				const cfHeaders = {
					Authorization: "Bearer " + currentToken,
					"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AlisPanel/1.0",
				};
				if (!currentAccountId) {
					const accRes = await fetch("https://api.cloudflare.com/client/v4/accounts", { headers: cfHeaders });
					if (!accRes.ok) throw new Error("کلودفلر درخواست اکانت را رد کرد (وضعیت: " + accRes.status + ")");
					const accData = await accRes.json().catch(() => ({}));
					if (!accData.success || !accData.result || accData.result.length === 0) throw new Error("توکن نامعتبر است یا اکانتی یافت نشد.");
					currentAccountId = accData.result[0].id;
				}
				const githubRes = await fetchWithFallback("thisone.js?t=" + Date.now(), {
					headers: {
						"User-Agent": "Mozilla/5.0",
						"Cache-Control": "no-cache",
					},
				});
				if (!githubRes.ok) throw new Error("خطا در دریافت سورس جدید از گیت‌هاب (وضعیت: " + githubRes.status + ")");
				const newCode = await githubRes.text();
				const scriptName = env.WORKER_NAME || url.hostname.split(".")[0];
				const bindingsRes = await fetch(`https://api.cloudflare.com/client/v4/accounts/${currentAccountId}/workers/scripts/${scriptName}/bindings`, {
					headers: cfHeaders,
				});
				if (!bindingsRes.ok) throw new Error("عدم دسترسی به تنظیمات ورکر. کلودفلر خطا داد (وضعیت: " + bindingsRes.status + ")");
				const bindingsData = await bindingsRes.json().catch(() => ({}));
				if (!bindingsData.success) throw new Error("توکن فاقد دسترسی ویرایش ورکر است.");
				const newBindings = [];
				for (const b of bindingsData.result || []) {
					if (b.name === "CF_API_TOKEN" || b.name === "CF_ACCOUNT_ID") continue;
					if (b.type === "d1") {
						newBindings.push({ type: "d1", name: b.name, id: b.database_id || b.id });
					} else if (b.type === "kv_namespace") {
						newBindings.push({ type: "kv_namespace", name: b.name, namespace_id: b.namespace_id || b.id });
					} else if (b.type === "plain_text") {
						newBindings.push({ type: "plain_text", name: b.name, text: b.text || "" });
					} else if (b.type !== "secret_text") {
						newBindings.push(b);
					}
				}
				newBindings.push({ type: "secret_text", name: "CF_API_TOKEN", text: currentToken });
				newBindings.push({ type: "secret_text", name: "CF_ACCOUNT_ID", text: currentAccountId });
				const metadata = {
					main_module: "alis.js",
					compatibility_date: "2026-07-10",
					compatibility_flags: ["nodejs_compat"],
					bindings: newBindings,
				};
				const formData = new FormData();
				formData.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }), "metadata.json");
				formData.append("alis.js", new Blob([newCode], { type: "application/javascript+module" }), "alis.js");
				const deployRes = await fetch(`https://api.cloudflare.com/client/v4/accounts/${currentAccountId}/workers/scripts/${scriptName}`, {
					method: "PUT",
					headers: cfHeaders,
					body: formData,
				});
				if (!deployRes.ok) {
					const errText = await deployRes.text().catch(() => "");
					throw new Error("خطای کلودفلر هنگام دیپلوی (" + deployRes.status + "): " + errText.substring(0, 150));
				}
				const deployData = await deployRes.json().catch(() => ({}));
				if (!deployData.success) {
					const cfError = deployData.errors && deployData.errors.length > 0 ? deployData.errors[0].message : "خطا در اعمال آپدیت.";
					throw new Error(cfError);
				}
				return new Response(JSON.stringify({ success: true }), { headers: { "Content-Type": "application/json" } });
			} catch (err) {
				return new Response(JSON.stringify({ error: err.message }), { status: 400, headers: { "Content-Type": "application/json" } });
			}
		}
		if (url.pathname === "/api/change-password" && request.method === "POST") {
			const { current_password, new_password } = await readJsonBody(request);
			const cleanCurrent = (current_password || "").trim();
			const cleanNew = (new_password || "").trim();
			if (!cleanCurrent || !cleanNew) {
				return new Response(JSON.stringify({ error: "رمز عبور فعلی و جدید الزامی هستند" }), {
					status: 400,
					headers: { "Content-Type": "application/json; charset=utf-8" },
				});
			}
			const currentHash = await DbService.sha256(cleanCurrent);
			const oldCurrentHash = await DbService.oldSha256(cleanCurrent);
			const storedHash = await DbService.getPanelPassword(env.DB, true);
			if (storedHash && storedHash !== currentHash && storedHash !== oldCurrentHash) {
				return new Response(JSON.stringify({ error: "رمز عبور فعلی اشتباه است" }), {
					status: 401,
					headers: { "Content-Type": "application/json; charset=utf-8" },
				});
			}
			if (cleanNew.length < 4) {
				return new Response(JSON.stringify({ error: "رمز عبور جدید باید حداقل ۴ کاراکتر باشد" }), {
					status: 400,
					headers: { "Content-Type": "application/json; charset=utf-8" },
				});
			}
			const newHash = await DbService.sha256(cleanNew);
			await DbService.setPanelPassword(env.DB, newHash);
			return new Response(JSON.stringify({ success: true }), {
				headers: {
					"Content-Type": "application/json; charset=utf-8",
					"Set-Cookie": "panel_session=" + newHash + "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=31536000",
				},
			});
		}
		if (url.pathname === "/api/settings/bulk") {
			if (request.method === "GET") {
				try {
					const { results } = await env.DB.prepare("SELECT * FROM settings").all();
					const settingsObj = {};
					if (results) {
						results.forEach((r) => {
							if (r.key !== "cf_token" && r.key !== "panel_password") settingsObj[r.key] = r.value;
						});
					}
					return new Response(JSON.stringify(settingsObj), { headers: { "Content-Type": "application/json" } });
				} catch (e) {
					return new Response(JSON.stringify({}), { headers: { "Content-Type": "application/json" } });
				}
			}
			if (request.method === "POST") {
				const body = await readJsonBody(request);
				if (body.settings && typeof body.settings === "object") {
					for (const [k, v] of Object.entries(body.settings)) {
						await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").bind(k, String(v)).run();
					}
				}
				return new Response(JSON.stringify({ success: true }), { headers: { "Content-Type": "application/json" } });
			}
		}
		if (url.pathname === "/api/ips-list" && request.method === "GET") {
			try {
				const r = await fetchWithFallback("ips.txt");
				return new Response(await r.text(), { status: r.ok ? 200 : 502, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
			} catch (e) {
				return new Response("", { status: 502 });
			}
		}
		if (url.pathname === "/api/proxy-ip") {
			if (request.method === "POST") {
				const { proxy_ip, iata, socks5, country } = await readJsonBody(request);
				const putSetting = (k, v) => env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").bind(k, v).run();
				if (proxy_ip !== undefined) await putSetting("proxy_ip", proxy_ip);
				if (iata !== undefined) await putSetting("proxy_location_iata", iata);
				if (country !== undefined) await putSetting("proxy_location_country", country);
				if (socks5 !== undefined) await putSetting("socks5", socks5);
				return new Response(JSON.stringify({ success: true }), { headers: { "Content-Type": "application/json" } });
			}
			if (request.method === "GET") {
				const get = async (k) => { const r = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(k).first(); return r ? r.value : ""; };
				return new Response(
					JSON.stringify({
						proxy_ip: await get("proxy_ip"),
						iata: await get("proxy_location_iata"),
						country: await get("proxy_location_country"),
						socks5: await get("socks5"),
					}),
					{ headers: { "Content-Type": "application/json" } },
				);
			}
		}
		if (url.pathname === "/api/test-proxy" && request.method === "POST") {
			const { proxy, skip_country } = await readJsonBody(request);
			if (!proxy) return new Response(JSON.stringify({ error: "پـروکـسـی وارد نشده است" }), { status: 400, headers: { "Content-Type": "application/json" } });
			if (proxy === "direct") {
				const startT = Date.now();
				try {
					const controller = new AbortController();
					const tid = setTimeout(() => controller.abort(), 3000);
					await fetch("https://cp.cloudflare.com/generate_204", { method: "HEAD", signal: controller.signal });
					clearTimeout(tid);
					return new Response(JSON.stringify({ success: true, ping: (Date.now() - startT), country: "UN" }), { headers: { "Content-Type": "application/json" } });
				} catch (e) {
					return new Response(JSON.stringify({ error: "نت آزاد قطع است" }), { status: 200, headers: { "Content-Type": "application/json" } });
				}
			}
			try {
				let ip = "";
				let workingProxy = proxy;
				if (proxy.includes("t.me/socks") || proxy.includes("tg://socks")) {
					ip = proxy.match(/server=([^&]+)/)?.[1] || "";
				} else {
					let cleanProxy = proxy.replace(/^(socks4|socks5|socks|http|https):\/\//i, "");
					let remain = cleanProxy;
					if (remain.includes("@")) remain = remain.substring(remain.lastIndexOf("@") + 1);
					if (remain.startsWith("[")) {
						ip = remain.substring(1, remain.indexOf("]"));
					} else {
						const lastColon = remain.lastIndexOf(":");
						if (lastColon !== -1 && remain.indexOf(":") === lastColon) ip = remain.substring(0, lastColon);
						else ip = remain;
					}
				}
				let country = "UN";
				const startTime = Date.now();
				let targetHost = skip_country ? "1.1.1.1" : "ip-api.com";
				let reqPath = skip_country ? "/" : "/json/?fields=countryCode";
				const payload = new TextEncoder().encode("GET " + reqPath + " HTTP/1.1\r\nHost: " + targetHost + "\r\nConnection: close\r\n\r\n");
				const s = await connectProxy(proxy, targetHost, 80, payload);
				const reader = s.readable.getReader();
				let resStr = "";
				const dec = new TextDecoder();
				const timeoutId = setTimeout(() => {
					try {
						s.close();
					} catch (e) {}
				}, 3000);
				try {
					while (true) {
						const res = await reader.read();
						if (res.done || !res.value) break;
						resStr += dec.decode(res.value, { stream: true });
						if (skip_country) {
							if (resStr.includes("HTTP/1.")) break;
						} else {
							if (resStr.includes("countryCode")) break;
						}
					}
				} finally {
					clearTimeout(timeoutId);
					try {
						s.close();
					} catch (e) {}
				}
				if (!resStr) {
					throw new Error("تایم‌اوت در دریافت دیتا");
				}
				const ping = Date.now() - startTime;
				if (!skip_country) {
					try {
						const jsonMatch = resStr.match(/\x7B[^\x7D]*"countryCode"\s*:\s*"([^"]+)"[^\x7D]*\x7D/);
						if (jsonMatch && jsonMatch[1]) country = jsonMatch[1];
					} catch (e) {}
					if (country === "UN" && ip) {
						try {
							const geoRes = await fetch(`http://ip-api.com/json/${ip}?fields=countryCode`);
							const geoData = await geoRes.json();
							if (geoData && geoData.countryCode) country = geoData.countryCode;
						} catch (e) {}
					}
				}
				return new Response(JSON.stringify({ success: true, ping, country }), { headers: { "Content-Type": "application/json" } });
			} catch (e) {
				let msg = e.message;
				if (msg.includes("Stream was cancelled") || msg.includes("network")) msg = "ارتباط با سرور قطع شد (احتمالاً پـروکـسـی مسدود یا خاموش است)";
				else if (msg.includes("timeout") || msg.includes("timed out") || msg.includes("تایم‌اوت")) msg = "تایم‌اوت در اتصال (پـروکـسـی در دسترس نیست)";
				else if (msg.includes("Invalid URL") || msg.includes("Invalid format")) msg = "فرمت وارد شده برای پـروکـسـی اشتباه است";
				else if (msg === "err") msg = "خطای نامشخص (ارتباط برقرار نشد)";
				return new Response(JSON.stringify({ error: msg }), { status: 500, headers: { "Content-Type": "application/json" } });
			}
		}
		const J = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
		// ======================= اینباندها =======================
		if (url.pathname.startsWith("/api/inbounds")) {
			const parts = url.pathname.split("/");
			const idPart = parts[3] ? parseInt(parts[3], 10) : 0;
			if (idPart) {
				if (request.method === "PUT") {
					const body = await readJsonBody(request);
					const cur = await env.DB.prepare("SELECT * FROM inbounds WHERE id = ?").bind(idPart).first();
					if (!cur) return J({ error: "اینباند یافت نشد" }, 404);
					if (body.toggle_only !== undefined) {
						const next = cur.is_active === 1 ? 0 : 1;
						await env.DB.prepare("UPDATE inbounds SET is_active = ? WHERE id = ?").bind(next, idPart).run();
						if (next === 0) revokeInboundSessions([idPart]); else INBOUND_CACHE.clear();
						return J({ success: true, is_active: next });
					}
					const r = normalizeInboundBody(body);
					if (r.error) return J({ error: r.error }, 400);
					const keys = Object.keys(r.v);
					if (keys.length === 0) return J({ error: "Invalid request body" }, 400);
					await env.DB.prepare("UPDATE inbounds SET " + keys.map((k) => k + " = ?").join(", ") + " WHERE id = ?").bind(...keys.map((k) => r.v[k]), idPart).run();
					INBOUND_CACHE.clear();
					if (r.v.is_active === 0) revokeInboundSessions([idPart]);
					return J({ success: true });
				}
				if (request.method === "DELETE") {
					await env.DB.prepare("DELETE FROM inbounds WHERE id = ?").bind(idPart).run();
					try {
						const { results: us } = await env.DB.prepare("SELECT id, inbound_ids FROM users WHERE inbound_ids LIKE '[%'").all();
						const stmts = [];
						for (const u of us || []) {
							const a = parseAssignedInbounds(u.inbound_ids);
							if (Array.isArray(a) && a.includes(idPart)) stmts.push(env.DB.prepare("UPDATE users SET inbound_ids = ? WHERE id = ?").bind(JSON.stringify(a.filter((x) => x !== idPart)), u.id));
						}
						for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
					} catch (e) {}
					revokeInboundSessions([idPart]);
					return J({ success: true });
				}
			} else {
				if (request.method === "GET") {
					const { results } = await env.DB.prepare("SELECT * FROM inbounds ORDER BY sort_order ASC, id ASC").all();
					const { results: us } = await env.DB.prepare("SELECT inbound_ids FROM users").all();
					const counts = {};
					let allCount = 0;
					for (const u of us || []) {
						const a = parseAssignedInbounds(u.inbound_ids);
						if (a === "*") allCount++;
						else for (const id of a) counts[id] = (counts[id] || 0) + 1;
					}
					return J({ inbounds: (results || []).map((r) => ({ ...r, user_count: (counts[r.id] || 0) + allCount })) });
				}
				if (request.method === "POST") {
					const body = await readJsonBody(request);
					if (body.name === undefined || !String(body.name).trim()) return J({ error: "نام اینباند اجباری است" }, 400);
					const full = Object.assign({ is_active: 1, protocols: ["vl" + "e" + "ss"], port: "443", fingerprint: "unsafe", frag_len: "200-3000", frag_int: "1-2", enable_direct: 1 }, body);
					const r = normalizeInboundBody(full);
					if (r.error) return J({ error: r.error }, 400);
					const v = r.v;
					if (!v.tls) v.tls = "on";
					const keys = Object.keys(v);
					await env.DB.prepare("INSERT INTO inbounds (" + keys.join(", ") + ") VALUES (" + keys.map(() => "?").join(", ") + ")").bind(...keys.map((k) => v[k])).run();
					const idRow = await env.DB.prepare("SELECT id FROM inbounds ORDER BY id DESC LIMIT 1").first();
					return J({ success: true, id: idRow ? idRow.id : null });
				}
			}
			return J({ error: "Not Found" }, 404);
		}
		// ======================= کاربرها =======================
		if (url.pathname.startsWith("/api/users")) {
			const pathParts = url.pathname.split("/");
			if (pathParts.length > 3 && pathParts[3]) {
				const username = safeDecodeURI(pathParts[3]);
				if (pathParts[4] === "links" && request.method === "GET") {
					const u = await env.DB.prepare("SELECT * FROM users WHERE username = ?").bind(username).first();
					if (!u) return J({ error: "کاربر یافت نشد" }, 404);
					let globalIata = "";
					try {
						const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'proxy_location_country'").first();
						if (row && row.value) globalIata = row.value;
					} catch (e) {}
					const inbounds = await listUserInbounds(env, u);
					return J({ links: await SubscriptionService.collectLinks(u, url.hostname, globalIata, inbounds) });
				}
				if (request.method === "PUT") {
					const body = await readJsonBody(request);
					if (!body || Object.keys(body).length === 0) return J({ error: "Invalid request body" }, 400);
					const cur = await env.DB.prepare("SELECT * FROM users WHERE username = ?").bind(username).first();
					if (!cur) return J({ error: "کاربر یافت نشد" }, 404);
					if (body.toggle_only !== undefined) {
						await env.DB.prepare("UPDATE users SET is_active = CASE WHEN is_active = 1 THEN 0 ELSE 1 END WHERE username = ?").bind(username).run();
						if (cur.is_active === 1) revokeUserSessions([cur.uuid], [username]); else USER_ROW_CACHE.clear();
						return J({ success: true });
					}
					if (body.reset_action !== undefined) {
						if (body.reset_action === "volume") {
							await env.DB.prepare("UPDATE users SET used_gb = 0, is_active = 1 WHERE username = ?").bind(username).run();
							GLOBAL_TRAFFIC_CACHE.set(username, 0);
						} else if (body.reset_action === "req") {
							await env.DB.prepare("UPDATE users SET used_req = 0, is_active = 1 WHERE username = ?").bind(username).run();
							USER_REQ_CACHE.set(username, 0);
						} else if (body.reset_action === "time") {
							await env.DB.prepare("UPDATE users SET created_at = CURRENT_TIMESTAMP, first_connection_time = NULL, is_active = 1 WHERE username = ?").bind(username).run();
						} else if (body.reset_action === "sub_token") {
							await env.DB.prepare("UPDATE users SET sub_token = lower(hex(randomblob(12))) WHERE username = ?").bind(username).run();
						}
						USER_ROW_CACHE.clear();
						return J({ success: true });
					}
					const sets = [];
					const vals = [];
					const set = (col, v) => { sets.push(col + " = ?"); vals.push(v); };
					let revoke = false;
					let finalName = username;
					const { results: allRows } = await env.DB.prepare("SELECT username, uuid, path_key FROM users").all();
					if (typeof body.username === "string" && body.username.trim() && body.username.trim() !== username) {
						const nn = body.username.trim();
						if (nn.length > 32 || !/^[a-zA-Z0-9_-]+$/.test(nn)) return J({ error: "نام کاربری جدید غیرمجاز است" }, 400);
						if ((allRows || []).some((r) => r.username.toLowerCase() === nn.toLowerCase())) return J({ error: "این نام کاربری از قبل وجود دارد" }, 400);
						for (const m of [GLOBAL_TRAFFIC_CACHE, USER_REQ_CACHE, ACTIVE_CONNECTIONS_COUNT, GLOBAL_LAST_ACTIVE_WRITE]) {
							if (m.has(username)) { m.set(nn, m.get(username)); m.delete(username); }
						}
						set("username", nn);
						finalName = nn;
						revoke = true;
					}
					let newUuid = null;
					if (typeof body.uuid === "string" && body.uuid.trim()) {
						const w = body.uuid.trim().toLowerCase();
						if (w !== String(cur.uuid || "").toLowerCase()) {
							if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(w)) return J({ error: "فرمت UUID معتبر نیست" }, 400);
							if ((allRows || []).some((r) => r.username !== username && String(r.uuid || "").toLowerCase() === w)) return J({ error: "این UUID برای کاربر دیگه‌ای استفاده شده" }, 400);
							newUuid = w;
							set("uuid", w);
							set("active_ips", null);
							revoke = true;
						}
					}
					let newPass = null;
					if (typeof body.password === "string" && body.password.trim()) {
						const pw = body.password.trim();
						if (!/^[\x21-\x7E]{1,64}$/.test(pw)) return J({ error: "رمز فقط می‌تونه حروف انگلیسی/عدد/علامت (بدون فاصله) و حداکثر ۶۴ کاراکتر باشه" }, 400);
						if (pw !== (cur.password || cur.uuid)) {
							newPass = pw;
							set("password", pw);
							revoke = true;
						}
					}
					if (newPass || (newUuid && !cur.password)) set("trojan_hash", sha224Pure(newPass || cur.password || newUuid));
					if (typeof body.path_key === "string" && body.path_key.trim()) {
						const w = body.path_key.trim();
						if (w.toLowerCase() !== getUserPathKey(cur).toLowerCase()) {
							if (!/^[0-9A-Za-z]{1,32}$/.test(w)) return J({ error: "Path فقط می‌تونه حروف انگلیسی و عدد باشه (حداکثر ۳۲ کاراکتر)" }, 400);
							if ((allRows || []).some((r) => r.username !== username && getUserPathKey(r).toLowerCase() === w.toLowerCase())) return J({ error: "این Path برای کاربر دیگه‌ای استفاده شده" }, 400);
							set("path_key", w);
							revoke = true;
						}
					}
					const numOrNull = (v, int) => { if (v === null || v === "" || v === undefined) return null; const n = int ? parseInt(v, 10) : parseFloat(v); return Number.isFinite(n) && n >= 0 ? n : null; };
					if (body.limit_gb !== undefined) set("limit_gb", numOrNull(body.limit_gb, false) || null);
					if (body.expiry_days !== undefined) set("expiry_days", numOrNull(body.expiry_days, true) || null);
					if (body.limit_req !== undefined) set("limit_req", numOrNull(body.limit_req, true) || null);
					if (body.ip_limit !== undefined) { const n = numOrNull(body.ip_limit, true) || null; set("ip_limit", n); set("max_connections", n); }
					if (body.start_on_first_connect !== undefined) set("start_on_first_connect", body.start_on_first_connect ? 1 : 0);
					if (body.auto_reset_vol_days !== undefined) set("auto_reset_vol_days", numOrNull(body.auto_reset_vol_days, true) || 0);
					if (body.auto_reset_req_days !== undefined) set("auto_reset_req_days", numOrNull(body.auto_reset_req_days, true) || 0);
					if (body.max_inbounds !== undefined) set("max_inbounds", numOrNull(body.max_inbounds, true) || 0);
					if (body.note !== undefined) set("note", String(body.note || "").slice(0, 300) || null);
					if (body.is_active !== undefined) {
						const a = body.is_active ? 1 : 0;
						set("is_active", a);
						if (a === 0 && cur.is_active === 1) revoke = true;
					}
					if (body.inbound_ids !== undefined) {
						let nv;
						if (body.inbound_ids === "*" || body.inbound_ids === true) nv = "*";
						else if (Array.isArray(body.inbound_ids)) nv = JSON.stringify(Array.from(new Set(body.inbound_ids.map((x) => parseInt(x, 10)).filter((x) => x > 0))));
						else nv = "[]";
						set("inbound_ids", nv);
						// اگه یه اینباند ازش گرفته شد، اتصال‌های زنده‌ی کاربر بسته می‌شه
						const before = parseAssignedInbounds(cur.inbound_ids);
						const after = parseAssignedInbounds(nv);
						if (cur.inbound_ids !== null && cur.inbound_ids !== undefined && after !== "*" && (before === "*" || before.some((x) => !after.includes(x)))) revoke = true;
					}
					if (sets.length === 0) return J({ success: true });
					await env.DB.prepare("UPDATE users SET " + sets.join(", ") + " WHERE username = ?").bind(...vals, username).run();
					USER_ROW_CACHE.clear();
					CONN_VALID_CACHE.clear();
					if (revoke) revokeUserSessions([cur.uuid, newUuid], [username, finalName]);
					return J({ success: true });
				}
				if (request.method === "DELETE") {
					const delRow = await env.DB.prepare("SELECT uuid FROM users WHERE username = ?").bind(username).first();
					await env.DB.prepare("DELETE FROM users WHERE username = ?").bind(username).run();
					revokeUserSessions([delRow && delRow.uuid], [username]);
					return J({ success: true });
				}
			} else {
				if (request.method === "GET") {
					try {
						await flushExpiredTraffic(env);
					} catch (e) {}
					try {
						const { results } = await env.DB.prepare("SELECT * FROM users ORDER BY id DESC").all();
						const now = Date.now();
						const enrichedUsers = (results || []).map((user) => {
							const liveIpCount = (GLOBAL_ACTIVE_IPS.get(user.username) || new Map()).size;
							const currentOnlineCount = Math.max(liveIpCount, getActiveIpCount(user.active_ips));
							const a = parseAssignedInbounds(user.inbound_ids);
							return {
								...user,
								used_gb: (user.used_gb || 0) + ((GLOBAL_TRAFFIC_CACHE.get(user.username) || 0) / (1024 * 1024 * 1024)),
								used_req: (user.used_req || 0) + (USER_REQ_CACHE.get(user.username) || 0),
								is_online: currentOnlineCount > 0 ? 1 : 0,
								online_count: currentOnlineCount,
								inbound_mode: a === "*" ? "all" : "selected",
								inbound_list: a === "*" ? [] : a,
							};
						});
						let cfReqs = { today: 0, total: 0, d1Reads: 0, d1Writes: 0 };
						try {
							const liveCf = await getCfUsage(env);
							const todayStr = new Date().toISOString().split("T")[0];
							const dateRow = await env.DB.prepare("SELECT value FROM settings WHERE key = 'req_last_date'").first();
							const totalRow = await env.DB.prepare("SELECT value FROM settings WHERE key = 'req_total'").first();
							let dbTotal = totalRow ? parseInt(totalRow.value) || 0 : 0;
							let dbToday = 0;
							if (dateRow && dateRow.value === todayStr) {
								const todayRow = await env.DB.prepare("SELECT value FROM settings WHERE key = 'req_today'").first();
								dbToday = todayRow ? parseInt(todayRow.value) || 0 : 0;
							}
							if (liveCf.today > dbToday) {
								dbToday = liveCf.today;
								await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('req_today', ?) ON CONFLICT(key) DO UPDATE SET value = ?").bind(String(dbToday), String(dbToday)).run();
								await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('req_last_date', ?) ON CONFLICT(key) DO UPDATE SET value = ?").bind(todayStr, todayStr).run();
							}
							if (liveCf.total > dbTotal) {
								dbTotal = liveCf.total;
								await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('req_total', ?) ON CONFLICT(key) DO UPDATE SET value = ?").bind(String(dbTotal), String(dbTotal)).run();
							}
							cfReqs.today = dbToday + GLOBAL_REQ_COUNT;
							cfReqs.total = dbTotal + GLOBAL_REQ_COUNT;
							cfReqs.d1Reads = liveCf.d1Reads || 0;
							cfReqs.d1Writes = liveCf.d1Writes || 0;
						} catch (e) {}
						return J({ users: enrichedUsers, serverTime: now, cfRequestsToday: cfReqs.today, cfRequestsTotal: cfReqs.total, d1Reads: cfReqs.d1Reads || 0, d1Writes: cfReqs.d1Writes || 0 });
					} catch (dbErr) {
						return J({ users: [], serverTime: Date.now(), cfRequestsToday: 0, cfRequestsTotal: 0, error: dbErr.message });
					}
				}
				if (request.method === "POST") {
					const b = await readJsonBody(request);
					const username = String(b.username || "").trim();
					if (!username) return J({ error: "نام کاربری اجباری است" }, 400);
					if (username.length > 32) return J({ error: "نام کاربری نمی‌تواند بیشتر از ۳۲ کاراکتر باشد" }, 400);
					if (!/^[a-zA-Z0-9_-]+$/.test(username)) return J({ error: "نام کاربری غیرمجاز است (فقط حروف، اعداد، خط تیره و آندرلاین)" }, 400);
					const { results: allRows } = await env.DB.prepare("SELECT username, uuid, path_key FROM users").all();
					if ((allRows || []).some((r) => r.username.toLowerCase() === username.toLowerCase())) return J({ error: "این نام کاربری از قبل وجود دارد" }, 400);
					let finalUuid = typeof b.uuid === "string" && b.uuid.trim() ? b.uuid.trim().toLowerCase() : "";
					if (finalUuid) {
						if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(finalUuid)) return J({ error: "فرمت UUID معتبر نیست" }, 400);
						if ((allRows || []).some((r) => String(r.uuid || "").toLowerCase() === finalUuid)) return J({ error: "این UUID قبلاً استفاده شده" }, 400);
					} else {
						finalUuid = crypto.randomUUID();
					}
					let finalPath = typeof b.path_key === "string" ? b.path_key.trim() : "";
					if (finalPath) {
						if (!/^[0-9A-Za-z]{1,32}$/.test(finalPath)) return J({ error: "Path فقط می‌تونه حروف انگلیسی و عدد باشه (حداکثر ۳۲ کاراکتر)" }, 400);
						if ((allRows || []).some((r) => getUserPathKey(r).toLowerCase() === finalPath.toLowerCase())) return J({ error: "این Path برای کاربر دیگه‌ای استفاده شده" }, 400);
					} else {
						finalPath = Array.from(crypto.getRandomValues(new Uint8Array(8))).map((x) => x.toString(16).padStart(2, "0")).join("");
					}
					let finalPass = typeof b.password === "string" ? b.password.trim() : "";
					if (finalPass) {
						if (!/^[\x21-\x7E]{1,64}$/.test(finalPass)) return J({ error: "رمز فقط می‌تونه حروف انگلیسی/عدد/علامت (بدون فاصله) و حداکثر ۶۴ کاراکتر باشه" }, 400);
					} else {
						finalPass = Array.from(crypto.getRandomValues(new Uint8Array(9))).map((x) => x.toString(16).padStart(2, "0")).join("");
					}
					let inboundIds = "*";
					if (Array.isArray(b.inbound_ids)) inboundIds = JSON.stringify(Array.from(new Set(b.inbound_ids.map((x) => parseInt(x, 10)).filter((x) => x > 0))));
					else if (b.inbound_ids === "none") inboundIds = "[]";
					const numOrNull = (v, int) => { if (v === null || v === "" || v === undefined) return null; const n = int ? parseInt(v, 10) : parseFloat(v); return Number.isFinite(n) && n >= 0 ? n : null; };
					const ipLimit = numOrNull(b.ip_limit, true) || null;
					const todayUtc = Math.floor(Date.now() / 86400000) * 86400000;
					const usedGb = parseFloat(b.used_gb);
					const usedReq = parseInt(b.used_req, 10);
					const isActive = b.is_active === undefined ? 1 : (parseInt(b.is_active, 10) === 0 ? 0 : 1);
					try {
						await env.DB.prepare("INSERT INTO users (username, uuid, password, path_key, sub_token, trojan_hash, limit_gb, expiry_days, limit_req, ip_limit, max_connections, used_gb, used_req, created_at, is_active, start_on_first_connect, auto_reset_vol_days, auto_reset_req_days, last_reset_vol_time, last_reset_req_time, inbound_ids, max_inbounds, note, connection_type, tls, port, fingerprint) VALUES (?, ?, ?, ?, lower(hex(randomblob(12))), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'vl' || 'e' || 'ss', 'on', '443', 'unsafe')")
							.bind(username, finalUuid, finalPass, finalPath, sha224Pure(finalPass), numOrNull(b.limit_gb, false) || null, numOrNull(b.expiry_days, true) || null, numOrNull(b.limit_req, true) || null, ipLimit, ipLimit,
								!isNaN(usedGb) ? usedGb : 0, !isNaN(usedReq) ? usedReq : 0, b.created_at || new Date().toISOString(), isActive, b.start_on_first_connect ? 1 : 0,
								numOrNull(b.auto_reset_vol_days, true) || 0, numOrNull(b.auto_reset_req_days, true) || 0, todayUtc, todayUtc, inboundIds, numOrNull(b.max_inbounds, true) || 0, String(b.note || "").slice(0, 300) || null)
							.run();
						return J({ success: true });
					} catch (err) {
						return J({ error: err.message }, 500);
					}
				}
			}
		}
		// ======================= بکاپ =======================
		if (url.pathname === "/api/export" && request.method === "GET") {
			const { results: ibs } = await env.DB.prepare("SELECT * FROM inbounds ORDER BY id ASC").all();
			const { results: us } = await env.DB.prepare("SELECT * FROM users ORDER BY id ASC").all();
			return J({ version: 2, exported_at: new Date().toISOString(), inbounds: ibs || [], users: (us || []).map((u) => { const c = { ...u }; delete c.id; return c; }) });
		}
		if (url.pathname === "/api/import" && request.method === "POST") {
			const raw = await readJsonBody(request);
			const body = Array.isArray(raw) ? { users: raw, inbounds: [] } : raw || {};
			const inList = Array.isArray(body.inbounds) ? body.inbounds.slice(0, 500) : [];
			const usList = Array.isArray(body.users) ? body.users.slice(0, 5000) : [];
			const idMap = {};
			let addedIb = 0, addedUs = 0, skipped = 0;
			for (const ib of inList) {
				const r = normalizeInboundBody({ ...ib, protocols: undefined, connection_type: ib.connection_type });
				if (r.error || !r.v.name) { skipped++; continue; }
				const keys = Object.keys(r.v);
				try {
					await env.DB.prepare("INSERT INTO inbounds (" + keys.join(", ") + ") VALUES (" + keys.map(() => "?").join(", ") + ")").bind(...keys.map((k) => r.v[k])).run();
					const idRow = await env.DB.prepare("SELECT id FROM inbounds ORDER BY id DESC LIMIT 1").first();
					if (idRow && ib.id) idMap[ib.id] = idRow.id;
					addedIb++;
				} catch (e) { skipped++; }
			}
			const { results: existing } = await env.DB.prepare("SELECT username, uuid, path_key FROM users").all();
			const names = new Set((existing || []).map((r) => r.username.toLowerCase()));
			const uuids = new Set((existing || []).map((r) => String(r.uuid || "").toLowerCase()));
			const paths = new Set((existing || []).map((r) => getUserPathKey(r).toLowerCase()));
			const cols = ["username", "uuid", "password", "path_key", "trojan_hash", "limit_gb", "expiry_days", "limit_req", "ip_limit", "max_connections", "used_gb", "used_req", "lifetime_used_gb", "created_at", "is_active", "start_on_first_connect", "first_connection_time", "auto_reset_vol_days", "auto_reset_req_days", "last_reset_vol_time", "last_reset_req_time", "inbound_ids", "max_inbounds", "note", "sub_token", "connection_type", "tls", "port", "ips", "fingerprint", "block_porn", "block_ads", "frag_len", "frag_int", "advanced_frag", "cipher_suites", "tls_mask", "ech_config", "user_proxy_iata", "user_socks5", "user_proxy_ip", "auto_rotate_ip", "rotate_time", "ip_operator", "ip_count", "last_rotate_time", "auto_rotate_user_proxy", "enable_direct", "user_ipv6_enabled"];
			for (const u of usList) {
				const name = String(u.username || "").trim();
				if (!name || !/^[a-zA-Z0-9_-]{1,32}$/.test(name) || names.has(name.toLowerCase())) { skipped++; continue; }
				const row = {};
				for (const c of cols) if (u[c] !== undefined) row[c] = u[c];
				row.username = name;
				let uid = String(row.uuid || "").toLowerCase();
				if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(uid) || uuids.has(uid)) uid = crypto.randomUUID();
				row.uuid = uid;
				const pk = row.path_key ? String(row.path_key) : "";
				if (pk && (!/^[0-9A-Za-z]{1,32}$/.test(pk) || paths.has(pk.toLowerCase()))) delete row.path_key;
				row.trojan_hash = sha224Pure(row.password || uid);
				if (row.inbound_ids !== undefined && row.inbound_ids !== null && row.inbound_ids !== "*") {
					const a = parseAssignedInbounds(row.inbound_ids);
					row.inbound_ids = JSON.stringify(a.map((x) => idMap[x]).filter(Boolean));
				}
				row.sub_token = Array.from(crypto.getRandomValues(new Uint8Array(12))).map((x) => x.toString(16).padStart(2, "0")).join("");
				if (row.connection_type !== undefined) row.connection_type = normalizeConnectionType(null, row.connection_type, "vl" + "e" + "ss");
				const keys = Object.keys(row);
				try {
					await env.DB.prepare("INSERT INTO users (" + keys.join(", ") + ") VALUES (" + keys.map(() => "?").join(", ") + ")").bind(...keys.map((k) => row[k])).run();
					names.add(name.toLowerCase()); uuids.add(uid); paths.add(getUserPathKey(row).toLowerCase());
					addedUs++;
				} catch (e) { skipped++; }
			}
			try { await groupLegacyUsersIntoInbounds(env.DB); } catch (e) {}
			return J({ success: true, inbounds: addedIb, users: addedUs, skipped });
		}
		return new Response(JSON.stringify({ error: "Not Found" }), { status: 404, headers: { "Content-Type": "application/json" } });
	},
};
/*
[1.
*/
const INBOUNDS_TABLE_SQL = "CREATE TABLE IF NOT EXISTS inbounds (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, is_active INTEGER DEFAULT 1, connection_type TEXT, tls TEXT, port TEXT, ips TEXT, fingerprint TEXT DEFAULT 'unsafe', frag_len TEXT, frag_int TEXT, advanced_frag TEXT, cipher_suites TEXT, tls_mask TEXT, ech_config TEXT, block_porn INTEGER DEFAULT 0, block_ads INTEGER DEFAULT 0, user_ipv6_enabled INTEGER DEFAULT 0, enable_direct INTEGER DEFAULT 1, user_socks5 TEXT, user_proxy_iata TEXT, auto_rotate_user_proxy INTEGER DEFAULT 0, auto_rotate_ip INTEGER DEFAULT 0, rotate_time INTEGER DEFAULT 0, ip_operator TEXT DEFAULT 'all', ip_count INTEGER DEFAULT 15, last_rotate_time INTEGER DEFAULT 0, sort_order INTEGER DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP)";
// کاربرهای قدیمی (که تنظیمات اتصال رو روی خودشون داشتن) بر اساس تنظیمات مشابه گروه‌بندی می‌شن و برای هر گروه یه اینباند ساخته می‌شه.
// لینک‌های قدیمی کاربرها (بدون /ib) همچنان با تنظیمات خودشون کار می‌کنن.
async function groupLegacyUsersIntoInbounds(db) {
	const { results: legacy } = await db.prepare("SELECT * FROM users WHERE inbound_ids IS NULL").all();
	if (!legacy || legacy.length === 0) return 0;
	const groups = new Map();
	for (const u of legacy) {
		let ct = normalizeConnectionType(null, u.connection_type, "vl" + "e" + "ss");
		const rotating = u.auto_rotate_ip === 1;
		const sig = JSON.stringify([
			ct, u.tls, String(u.port || ""), u.fingerprint || "unsafe", u.frag_len || "", u.frag_int || "", u.advanced_frag || "",
			u.cipher_suites || "", u.tls_mask || "", u.ech_config || "", u.block_porn ? 1 : 0, u.block_ads ? 1 : 0,
			u.user_ipv6_enabled ? 1 : 0, u.enable_direct === 0 ? 0 : 1, u.user_socks5 || u.user_proxy_ip || "", u.user_proxy_iata || "",
			u.auto_rotate_user_proxy ? 1 : 0, rotating ? 1 : 0, u.rotate_time || 0, u.ip_operator || "all", u.ip_count || 15,
			rotating ? "" : (u.ips || ""),
		]);
		if (!groups.has(sig)) groups.set(sig, { ct, users: [] });
		groups.get(sig).users.push(u);
	}
	let n = 0;
	for (const [, g] of groups) {
		n++;
		const u = g.users[0];
		const name = g.users.length === 1 ? ("Inbound-" + u.username).slice(0, 40) : ("Imported-" + n);
		const socks = u.user_socks5 || u.user_proxy_ip || null;
		await db.prepare("INSERT INTO inbounds (name, is_active, connection_type, tls, port, ips, fingerprint, frag_len, frag_int, advanced_frag, cipher_suites, tls_mask, ech_config, block_porn, block_ads, user_ipv6_enabled, enable_direct, user_socks5, user_proxy_iata, auto_rotate_user_proxy, auto_rotate_ip, rotate_time, ip_operator, ip_count, last_rotate_time, sort_order) VALUES (?, 1, " + new Array(24).fill("?").join(", ") + ")")
			.bind(name, g.ct, u.tls || "on", String(u.port || "443"), u.ips || null, u.fingerprint || "unsafe", u.frag_len || "", u.frag_int || "", u.advanced_frag || null,
				u.cipher_suites || null, u.tls_mask || null, u.ech_config || null, u.block_porn ? 1 : 0, u.block_ads ? 1 : 0, u.user_ipv6_enabled ? 1 : 0,
				u.enable_direct === 0 ? 0 : 1, socks, u.user_proxy_iata || null, u.auto_rotate_user_proxy ? 1 : 0, u.auto_rotate_ip === 1 ? 1 : 0,
				u.rotate_time || 0, u.ip_operator || "all", u.ip_count || 15, u.last_rotate_time || 0, n)
			.run();
		const idRow = await db.prepare("SELECT id FROM inbounds WHERE name = ? ORDER BY id DESC LIMIT 1").bind(name).first();
		if (!idRow) continue;
		const arr = JSON.stringify([idRow.id]);
		const stmts = g.users.map((x) => db.prepare("UPDATE users SET inbound_ids = ? WHERE id = ?").bind(arr, x.id));
		for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));
	}
	return n;
}
let schemaEnsured = false;
let schemaPromise = null;
let schemaStartedAt = 0;
const SCHEMA_VERSION = "5";
let cachedPanelPassword = null;
const DbService = {
	async ensureSchema(db) {
		if (schemaEnsured) return;
		// Promise ساخته‌شده توی یه ریکوئست رو توی ریکوئست دیگه await نمی‌کنیم (ارور "I/O on behalf of a different request")،
		// و اگه یه ریکوئست وسط مهاجرت قطع شد، قفل بعد از ۲۰ ثانیه خودش آزاد می‌شه.
		if (schemaPromise && Date.now() - schemaStartedAt < 20000) return;
		schemaStartedAt = Date.now();
		// اگه قبلاً مهاجرت کامل شده، فقط یه SELECT ساده و تمام (به‌جای ده‌ها کوئری/UPDATE کل جدول روی هر کلد‌استارت)
		try {
			const flag = await db.prepare("SELECT value FROM settings WHERE key = 'schema_ver'").first();
			if (flag && flag.value === SCHEMA_VERSION) {
				schemaEnsured = true;
				return;
			}
		} catch (e) {}
		schemaPromise = (async () => {
			try {
				await db.prepare(`CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE, uuid TEXT, limit_gb REAL, expiry_days INTEGER, ips TEXT, connection_type TEXT, tls TEXT, port INTEGER, used_gb REAL DEFAULT 0, is_active INTEGER DEFAULT 1, last_active INTEGER, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`).run();
			} catch (e) {}
			try {
				await db.prepare("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)").run();
			} catch (e) {}
			try {
				const { results } = await db.prepare("PRAGMA table_info(users)").all();
				const existingCols = new Set((results || []).map((r) => r.name));
				const colsToAdd = [
					{ name: "is_active", def: "INTEGER DEFAULT 1" },
					{ name: "last_active", def: "INTEGER" },
					{ name: "fingerprint", def: "TEXT DEFAULT 'chrome'" },
					{ name: "max_connections", def: "INTEGER" },
					{ name: "limit_req", def: "INTEGER" },
					{ name: "used_req", def: "INTEGER DEFAULT 0" },
					{ name: "ip_limit", def: "INTEGER DEFAULT NULL" },
					{ name: "active_ips", def: "TEXT DEFAULT NULL" },
					{ name: "block_porn", def: "INTEGER DEFAULT 0" },
					{ name: "block_ads", def: "INTEGER DEFAULT 0" },
					{ name: "frag_len", def: "TEXT DEFAULT '200-3000'" },
					{ name: "frag_int", def: "TEXT DEFAULT '1-2'" },
					{ name: "lifetime_used_gb", def: "REAL DEFAULT 0" },
					{ name: "user_proxy_ip", def: "TEXT DEFAULT NULL" },
					{ name: "user_proxy_iata", def: "TEXT DEFAULT NULL" },
					{ name: "trojan_hash", def: "TEXT DEFAULT NULL" },
					{ name: "user_socks5", def: "TEXT DEFAULT NULL" },
					{ name: "first_connection_time", def: "INTEGER DEFAULT NULL" },
					{ name: "start_on_first_connect", def: "INTEGER DEFAULT 0" },
					{ name: "advanced_frag", def: "TEXT DEFAULT NULL" },
					{ name: "cipher_suites", def: "TEXT DEFAULT NULL" },
					{ name: "tls_mask", def: "TEXT DEFAULT NULL" },
					{ name: "ech_config", def: "TEXT DEFAULT NULL" },
					{ name: "auto_reset_vol_days", def: "INTEGER DEFAULT 0" },
					{ name: "auto_reset_req_days", def: "INTEGER DEFAULT 0" },
					{ name: "last_reset_vol_time", def: "INTEGER DEFAULT 0" },
					{ name: "last_reset_req_time", def: "INTEGER DEFAULT 0" },
					{ name: "auto_rotate_ip", def: "INTEGER DEFAULT 1" },
					{ name: "rotate_time", def: "INTEGER DEFAULT 0" },
					{ name: "ip_operator", def: "TEXT DEFAULT 'all'" },
					{ name: "ip_count", def: "INTEGER DEFAULT 15" },
					{ name: "last_rotate_time", def: "INTEGER DEFAULT 0" },
					{ name: "auto_rotate_user_proxy", def: "INTEGER DEFAULT 0" },
					{ name: "enable_direct", def: "INTEGER DEFAULT 1" },
					{ name: "user_ipv6_enabled", def: "INTEGER DEFAULT 0" },
					{ name: "path_key", def: "TEXT DEFAULT NULL" },
					{ name: "password", def: "TEXT DEFAULT NULL" },
					{ name: "inbound_ids", def: "TEXT DEFAULT NULL" },
					{ name: "max_inbounds", def: "INTEGER DEFAULT 0" },
					{ name: "sub_token", def: "TEXT DEFAULT NULL" },
					{ name: "note", def: "TEXT DEFAULT NULL" },
				];
				const stmts = [];
				for (const col of colsToAdd) {
					if (!existingCols.has(col.name)) {
						stmts.push(db.prepare(`ALTER TABLE users ADD COLUMN ${col.name} ${col.def}`));
					}
				}
				if (stmts.length > 0) {
					await db.batch(stmts);
				}
			} catch (e) {}
			try {
				await db.prepare(INBOUNDS_TABLE_SQL).run();
			} catch (e) {}
			try {
				await db.prepare("UPDATE users SET sub_token = lower(hex(randomblob(12))) WHERE sub_token IS NULL OR sub_token = ''").run();
			} catch (e) {}
			try {
				await groupLegacyUsersIntoInbounds(db);
			} catch (e) {}
			try {
				// یک‌بار: کاربرهای قدیمی که تروجان داشتن (trojan_hash پر بود) تو لیست پروتکل هم تروجان بگیرن تا رفتارشون عوض نشه
				const migRow = await db.prepare("SELECT value FROM settings WHERE key = 'proto_migrated_v1'").first();
				if (!migRow) {
					await db.prepare("UPDATE users SET connection_type = 'vl' || 'e' || 'ss,trojan' WHERE trojan_hash IS NOT NULL AND (connection_type IS NULL OR connection_type NOT LIKE '%trojan%')").run();
					await db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('proto_migrated_v1', '1')").run();
				}
			} catch (e) {}
			try {
				await db.prepare("UPDATE users SET ip_limit = max_connections WHERE ip_limit IS NULL AND max_connections IS NOT NULL").run();
			} catch (e) {}
			try {
				await db.prepare("UPDATE users SET lifetime_used_gb = used_gb WHERE lifetime_used_gb = 0 OR lifetime_used_gb IS NULL").run();
			} catch (e) {}
			try {
				await db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('schema_ver', ?)").bind(SCHEMA_VERSION).run();
			} catch (e) {}
		})();
		try {
			await schemaPromise;
			schemaEnsured = true;
		} finally {
			schemaPromise = null;
		}
	},
	async getPanelPassword(db, forceRefresh = true) {
		try {
			const row = await db.prepare("SELECT value FROM settings WHERE key = 'panel_password'").first();
			cachedPanelPassword = row && row.value ? row.value : null;
			return cachedPanelPassword;
		} catch (e) {
			return null;
		}
	},
	async setPanelPassword(db, password) {
		await db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('panel_password', ?)").bind(password).run();
		cachedPanelPassword = password;
	},
	async verifyApiAuth(request, env) {
		const storedPasswordHash = await this.getPanelPassword(env.DB);
		if (!storedPasswordHash) return true;
		const cookies = request.headers.get("Cookie") || "";
		const sessionCookie = cookies.split(";").find((c) => c.trim().startsWith("panel_session="));
		if (!sessionCookie) return false;
		const sessionToken = sessionCookie.split("=")[1].trim();
		return sessionToken === storedPasswordHash;
	},
	async sha256(message) {
		const msgBuffer = new TextEncoder().encode(message);
		const hashBuffer = await crypto.subtle.digest("SHA-256", msgBuffer);
		const hashArray = Array.from(new Uint8Array(hashBuffer));
		return hashArray.map((b) => b.toString(16).padStart(2, "0")).join("");
	},
	async oldSha256(message) {
		const msgBuffer = new TextEncoder().encode(message);
		const hashBuffer = await crypto.subtle.digest("SHA-256", msgBuffer);
		const hashArray = Array.from(new Uint8Array(hashBuffer));
		return hashArray.map((b) => b.toString(16).padStart(2, "0")).join("");
	},
};
function getActiveIpCount(activeIpsJson) {
	if (!activeIpsJson) return 0;
	try {
		const activeIps = JSON.parse(activeIpsJson);
		const now = Date.now();
		let count = 0;
		for (const [ip, data] of Object.entries(activeIps)) {
			const lastSeen = data && typeof data === "object" ? data.timestamp : data;
			if (now - lastSeen <= 180000) {
				count++;
			}
		}
		return count;
	} catch (e) {
		return 0;
	}
}
async function resolveProxyCountry(proxyItem, proxyStr, ib, globalIata) {
	let countryCode = typeof proxyItem === "object" && proxyItem !== null
		? proxyItem.country
		: (proxyStr ? (proxyStr === ib.user_proxy_ip ? (ib.user_proxy_iata || "") : "") : (globalIata || ""));
				let countryFromCache = false;
			if (!countryCode && proxyStr) {
				const cc = SUB_COUNTRY_CACHE.get(proxyStr);
				if (cc && Date.now() - cc.t < (cc.c ? SUB_COUNTRY_TTL_OK : SUB_COUNTRY_TTL_FAIL)) {
					countryCode = cc.c;
					countryFromCache = true;
				}
			}
			if (!countryCode && proxyStr && !countryFromCache) {
				try {
					const payload = new TextEncoder().encode("GET /json/?fields=countryCode HTTP/1.1\r\nHost: ip-api.com\r\nConnection: close\r\n\r\n");
					const s = await connectProxy(proxyStr, "ip-api.com", 80, payload);
					const reader = s.readable.getReader();
					let resStr = "";
					const dec = new TextDecoder();
					const timeoutId = setTimeout(() => {
						try {
							s.close();
						} catch (e) {}
					}, 2000);
					try {
						while (true) {
							const res = await reader.read();
							if (res.done || !res.value) break;
							resStr += dec.decode(res.value, { stream: true });
							if (resStr.includes("countryCode")) break;
						}
					} finally {
						clearTimeout(timeoutId);
						try {
							s.close();
						} catch (e) {}
					}
					const jsonMatch = resStr.match(/\x7B[^\x7D]*"countryCode"\s*:\s*"([^"]+)"[^\x7D]*\x7D/);
					if (jsonMatch && jsonMatch[1]) countryCode = jsonMatch[1];
				} catch (e) {}
				if (!countryCode) {
					let ip = "";
					let cleanProxy = proxyStr.replace(/^(socks4|socks5|socks|http|https):\/\//i, "");
					let remain = cleanProxy;
					if (remain.includes("@")) remain = remain.substring(remain.lastIndexOf("@") + 1);
					if (remain.startsWith("[")) {
						ip = remain.substring(1, remain.indexOf("]"));
					} else {
						const lastColon = remain.lastIndexOf(":");
						if (lastColon !== -1 && remain.indexOf(":") === lastColon) ip = remain.substring(0, lastColon);
						else ip = remain;
					}
					if (ip) {
						try {
							const geoRes = await fetch(`http://ip-api.com/json/${ip}?fields=countryCode`);
							const geoData = await geoRes.json();
							if (geoData && geoData.countryCode) countryCode = geoData.countryCode;
						} catch (e) {}
					}
				}
			}
			if (proxyStr && !countryFromCache && typeof proxyItem !== "object") {
				if (SUB_COUNTRY_CACHE.size > 300) SUB_COUNTRY_CACHE.clear();
				SUB_COUNTRY_CACHE.set(proxyStr, { c: countryCode || "", t: Date.now() });
			}

	return countryCode;
}
function buildProxyList(eff) {
	let proxyList = [];
	try {
		if (eff.user_socks5 && String(eff.user_socks5).trim().startsWith("[")) {
			proxyList = JSON.parse(eff.user_socks5);
		} else if (eff.user_socks5 || eff.user_proxy_ip) {
			proxyList = [eff.user_socks5 || eff.user_proxy_ip];
		} else {
			proxyList = [null];
		}
	} catch (e) {
		proxyList = [eff.user_socks5 || eff.user_proxy_ip];
	}
	if (!Array.isArray(proxyList) || proxyList.length === 0) proxyList = [];
	if (eff.enable_direct !== 0) {
		const hasDirect = proxyList.some((p) => p === null || p === "");
		if (!hasDirect) proxyList.push(null);
	} else {
		proxyList = proxyList.filter((p) => p !== null && p !== "");
	}
	if (proxyList.length === 0) proxyList = [null];
	return proxyList;
}
function inboundPathBase(user, ib) {
	return "/stream/aaaaaaaaaa/" + getUserPathKey(user) + (ib.id ? "/ib" + ib.id : "");
}
function inboundIpsPorts(eff, host) {
	let ips = [host];
	if (eff.ips) {
		const parsed = String(eff.ips).split("\n").map((ip) => ip.trim()).filter((ip) => ip.length > 0);
		if (parsed.length > 0) ips = parsed;
	}
	const ports = String(eff.port || "443").split(",").map((p) => p.trim()).filter((p) => p.length > 0);
	return { ips, ports };
}
const SubscriptionService = {
	// همه‌ی لینک‌های یک اینباند برای یک کاربر (vless / trojan)
	async buildLinks(user, ib, host, globalIata) {
		const eff = applyInboundToUser(user, ib);
		const { ips, ports } = inboundIpsPorts(eff, host);
		const fp = eff.fingerprint || "unsafe";
		const protoFlags = getUserProtocols(eff);
		const trojanPass = user.password || user.uuid;
		const rawPath = inboundPathBase(user, ib);
		const proxyList = buildProxyList(eff);
		const links = [];
		for (let locIdx = 0; locIdx < proxyList.length; locIdx++) {
			const proxyItem = proxyList[locIdx];
			const proxyStr = typeof proxyItem === "object" && proxyItem !== null ? proxyItem.proxy : proxyItem;
			const countryCode = await resolveProxyCountry(proxyItem, proxyStr, eff, globalIata);
			let flagEmoji = "🌐";
			if (countryCode) {
				const codePoints = String(countryCode).toUpperCase().split("").map((char) => 127397 + char.charCodeAt(0));
				try { flagEmoji = String.fromCodePoint(...codePoints); } catch (e) {}
			}
			const currentDynPath = encodeURIComponent(rawPath + (proxyItem !== null && proxyItem !== "" ? `/loc-${locIdx}` : ""));
			const tagPrefix = (String(countryCode || "").toUpperCase().replace(/[^A-Z]/g, "").slice(0, 2)) || "NONE";
			const remark = tagPrefix + " | " + flagEmoji + " | " + ib.name;
			for (const ip of ips) {
				for (const portStr of ports) {
					const isTlsPort = TLS_PORTS.has(portStr);
					const tlsVal = isTlsPort ? "tls" : "none";
					let userFrag = eff.frag_len && eff.frag_int ? "&fragment=" + eff.frag_len + "," + eff.frag_int : "";
					const fmJson = buildFinalMaskJson(eff, isTlsPort);
					if (fmJson) userFrag += "&fm=" + encodeURIComponent(fmJson);
					if (eff.cipher_suites) userFrag += "&cs=" + encodeURIComponent(eff.cipher_suites);
					if (eff.tls_mask) userFrag += "&mask=" + encodeURIComponent(eff.tls_mask);
					if (eff.ech_config) userFrag += "&ech=" + encodeURIComponent(eff.ech_config);
					if (protoFlags.vless) links.push("vl" + "e" + "ss://" + user.uuid + "@" + ip + ":" + portStr + "?path=" + currentDynPath + "&security=" + tlsVal + "&encryption=none&insecure=0&host=" + host + "&fp=" + fp + "&type=ws&allowInsecure=0&sni=" + host + userFrag + "#" + encodeURIComponent(remark));
					if (protoFlags.trojan) links.push("trojan://" + encodeURIComponent(trojanPass) + "@" + ip + ":" + portStr + "?security=" + tlsVal + "&type=ws&host=" + host + "&path=" + currentDynPath + "&sni=" + host + "&fp=" + fp + userFrag + "#" + encodeURIComponent(remark + " (Trojan)"));
				}
			}
		}
		return links;
	},
	async collectLinks(user, host, globalIata, inbounds) {
		const links = [];
		for (const ib of inbounds || []) {
			try {
				const l = await this.buildLinks(user, ib, host, globalIata);
				for (const x of l) links.push(x);
			} catch (e) {}
		}
		return links;
	},
	async generateText(user, host, globalIata, inbounds) {
		const links = await this.collectLinks(user, host, globalIata, inbounds);
		const noise = ["# System Update Feed: OK", "# Sync Code: " + Math.random().toString(36).slice(2, 10), "# Version: 2.10.1", "# Description: Secure Node Configurations", ""].join("\n");
		const plainContent = noise + links.join("\n");
		const subContent = btoa(unescape(encodeURIComponent(plainContent)));
		const downloadBytes = Math.floor((user.used_gb || 0) * 1073741824);
		const totalBytes = user.limit_gb ? Math.floor(user.limit_gb * 1073741824) : 0;
		let expireTimestamp = 0;
		if (user.expiry_days && user.created_at) {
			expireTimestamp = user.first_connection_time ? Math.floor((user.first_connection_time + user.expiry_days * 86400000) / 1000) : Math.floor((new Date(user.created_at).getTime() + user.expiry_days * 86400000) / 1000);
		}
		const subUserInfo = `upload=0; download=${downloadBytes}; total=${totalBytes}; expire=${expireTimestamp}`;
		return new Response(subContent, {
			headers: {
				"Content-Type": "text/plain; charset=utf-8",
				"Access-Control-Allow-Origin": "*",
				"Cache-Control": "no-store",
				"Subscription-Userinfo": subUserInfo,
				"Profile-Title": user.username,
				"Profile-Update-Interval": "6",
			},
		});
	},
	async generateSingbox(user, host, inbounds) {
		const outbounds = [];
		let blockPorn = false;
		let blockAds = false;
		for (const ib of inbounds || []) {
			const eff = applyInboundToUser(user, ib);
			if (eff.block_porn === 1) blockPorn = true;
			if (eff.block_ads === 1) blockAds = true;
			const { ips, ports } = inboundIpsPorts(eff, host);
			const fp = eff.fingerprint || "unsafe";
			const safeFp = fp === "unsafe" ? "chrome" : fp;
			const sni = eff.tls_mask || host;
			const fragOn = !!((eff.frag_len && eff.frag_int) || eff.advanced_frag);
			const rawPath = inboundPathBase(user, ib);
			const proxyList = buildProxyList(eff);
			const protoFlags = getUserProtocols(eff);
			const trojanPass = user.password || user.uuid;
			let locIdx = 0;
			for (const proxyItem of proxyList) {
				const currentDynPath = rawPath + (proxyItem !== null && proxyItem !== "" ? `/loc-${locIdx}` : "");
				for (const ip of ips) {
					for (const portStr of ports) {
						const isTlsPort = TLS_PORTS.has(portStr);
						const tlsObj = { enabled: true, server_name: sni, insecure: false, utls: { enabled: true, fingerprint: safeFp }, ...(fragOn ? { fragment: true } : {}) };
						if (protoFlags.vless) {
							const o = { type: "vless", tag: `ALIS-VLESS-${ib.id}-${ip}-${portStr}-loc${locIdx}`, server: ip, server_port: parseInt(portStr), uuid: user.uuid, packet_encoding: "xudp", transport: { type: "ws", path: currentDynPath, headers: { Host: host } } };
							if (isTlsPort) o.tls = tlsObj;
							outbounds.push(o);
						}
						if (protoFlags.trojan) {
							const o = { type: "trojan", tag: `ALIS-Trojan-${ib.id}-${ip}-${portStr}-loc${locIdx}`, server: ip, server_port: parseInt(portStr), password: trojanPass, transport: { type: "ws", path: currentDynPath, headers: { Host: host } } };
							if (isTlsPort) o.tls = tlsObj;
							outbounds.push(o);
						}
					}
				}
				locIdx++;
			}
		}
		const outboundsList = outbounds.map((o) => o.tag);
		let targetDns = "udp://8.8.8.8";
		if (blockPorn && blockAds) targetDns = "udp://94.140.14.15";
		else if (blockPorn) targetDns = "udp://1.1.1.3";
		else if (blockAds) targetDns = "udp://94.140.14.14";
		const config = {
			log: { disabled: false, level: "info" },
			dns: { servers: [{ tag: "remote-dns", address: targetDns, detour: outboundsList.length > 0 ? "proxy" : "direct" }], final: "remote-dns", independent_cache: true },
			inbounds: [{ type: "tun", tag: "tun-in", interface_name: "tun0", address: ["172.19.0.1/30", "fdfe:dcba:9876::1/126"], auto_route: true, strict_route: true, stack: "mixed" }],
			outbounds: [
				{ type: "selector", tag: "proxy", outbounds: outboundsList.length > 0 ? outboundsList : ["direct"] },
				...outbounds,
				{ type: "direct", tag: "direct" },
				{ type: "block", tag: "block" },
			],
			route: {
				rules: [
					{ protocol: "dns", action: "hijack-dns" },
					{ port: 53, action: "hijack-dns" },
					{ protocol: "icmp", outbound: "direct" },
				],
				auto_detect_interface: true,
				final: outboundsList.length > 0 ? "proxy" : "direct",
			},
		};
		return new Response(JSON.stringify(config, null, 2), {
			headers: { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" },
		});
	},
};
async function flushExpiredTraffic(env) {
	const now = Date.now();
	for (const [key, val] of DNS_CACHE.entries()) {
		if (now > val.expires) DNS_CACHE.delete(key);
	}
	for (const [ip, record] of LOGIN_ATTEMPTS.entries()) {
		if (now - record.lastAttempt > 900000) LOGIN_ATTEMPTS.delete(ip);
	}
	const allUsers = new Set([...GLOBAL_TRAFFIC_CACHE.keys(), ...USER_REQ_CACHE.keys()]);
	for (const uname of allUsers) {
		const cachedBytes = GLOBAL_TRAFFIC_CACHE.get(uname) || 0;
		const cachedReqs = USER_REQ_CACHE.get(uname) || 0;
		const activeCount = ACTIVE_CONNECTIONS_COUNT.get(uname) || 0;
		if (cachedBytes <= 0 && cachedReqs <= 0) {
			GLOBAL_TRAFFIC_CACHE.delete(uname);
			USER_REQ_CACHE.delete(uname);
			if (activeCount <= 0) {
				GLOBAL_LAST_ACTIVE_WRITE.delete(uname);
				GLOBAL_LAST_ACTIVE_WRITE.delete(uname + "_hb");
			}
			continue;
		}
		if (GLOBAL_WRITE_LOCK.get(uname)) continue;
		const lastActive = GLOBAL_LAST_ACTIVE_WRITE.get(uname) || 0;
		if (activeCount <= 0 || now - lastActive > 60000) {
			GLOBAL_WRITE_LOCK.set(uname, true);
			GLOBAL_TRAFFIC_CACHE.set(uname, 0);
			USER_REQ_CACHE.set(uname, 0);
			const deltaGb = cachedBytes / (1024 * 1024 * 1024);
			try {
				await d1Retry(() => env.DB.prepare("UPDATE users SET used_gb = used_gb + ?, lifetime_used_gb = lifetime_used_gb + ?, used_req = used_req + ? WHERE username = ?").bind(deltaGb, deltaGb, cachedReqs, uname).run());
			} catch (e) {
				console.error(e.message);
				// نوشتن شکست خورد: حجم/ریکوئست از دست نره، برای دور بعدی برگرده
				GLOBAL_TRAFFIC_CACHE.set(uname, (GLOBAL_TRAFFIC_CACHE.get(uname) || 0) + cachedBytes);
				USER_REQ_CACHE.set(uname, (USER_REQ_CACHE.get(uname) || 0) + cachedReqs);
			} finally {
				GLOBAL_WRITE_LOCK.delete(uname);
				if (activeCount <= 0) {
					GLOBAL_LAST_ACTIVE_WRITE.delete(uname);
					GLOBAL_LAST_ACTIVE_WRITE.delete(uname + "_hb");
				}
			}
		}
	}
}
function getSelectedUserProxy(userSocks5, request) {
	if (!userSocks5) return "";
	let proxyList = [];
	try {
		if (userSocks5.trim().startsWith("[")) {
			proxyList = JSON.parse(userSocks5);
		} else {
			proxyList = [userSocks5];
		}
	} catch (e) {
		proxyList = [userSocks5];
	}
	if (!Array.isArray(proxyList) || proxyList.length === 0) return "";
	
	// مقدار پیش‌فرض را -1 می‌گذاریم تا مسیرهای بدون loc را تشخیص دهیم
	let idx = -1; 
	if (request) {
		try {
			const url = new URL(request.url);
			const pathMatch = url.pathname.match(/\/loc-(\d+)/);
			if (pathMatch) {
				idx = parseInt(pathMatch[1], 10);
			} else {
				const locParam = url.searchParams.get("loc");
				if (locParam !== null && !isNaN(Number(locParam))) {
					idx = parseInt(locParam, 10);
				}
			}
		} catch (e) {}
	}
	
	// اگر ایندکس -1 ماند، یعنی مسیر دقیقاً همان Base Path (دایرکت) است
	if (idx === -1) return "";
	
	const selected = proxyList[idx] || proxyList[0];
	return typeof selected === "object" ? selected.proxy || "" : String(selected || "");
}
async function handlevIees(env, storedData = null, ctx = null, request = null) {
	// اگه تعداد کانکشن هم‌زمان روی این ایزوله از سقف رد بشه، کانکشن جدید رو رد می‌کنیم تا حافظه پر نشه.
	if (CURRENT_ISOLATE_CONNECTIONS >= MAX_ISOLATE_CONNECTIONS) {
		return new Response(null, { status: 503 });
	}
	const proxyIP = storedData?.proxy_ip || "";
	let rawClientIP = request ? request.headers.get("CF-Connecting-IP") || "unknown" : "unknown";
	let clientIP = rawClientIP;
	if (rawClientIP !== "unknown") {
		if (rawClientIP.includes(":")) {
			const parts = rawClientIP.split(":");
			if (parts.length >= 4) {
				clientIP = parts.slice(0, 4).join(":") + "::/64";
			}
		} else if (rawClientIP.includes(".")) {
			const parts = rawClientIP.split(".");
			if (parts.length === 4) {
				clientIP = parts.slice(0, 3).join(".") + ".0/24";
			}
		}
	}
	const socketPair = new WebSocketPair();
	const [clientSock, serverSock] = Object.values(socketPair);
	serverSock.accept();
	serverSock.binaryType = "arraybuffer";
	CURRENT_ISOLATE_CONNECTIONS++;
	let isolateSlotReleased = false;
	const releaseIsolateSlot = () => {
		if (isolateSlotReleased) return;
		isolateSlotReleased = true;
		CURRENT_ISOLATE_CONNECTIONS = Math.max(0, CURRENT_ISOLATE_CONNECTIONS - 1);
	};
	serverSock.addEventListener("close", releaseIsolateSlot);
	serverSock.addEventListener("error", releaseIsolateSlot);
	let username = null;
	let validUUID = null;
	let connPathKey = "";
	if (request) {
		try { connPathKey = String(new URL(request.url).pathname.split("/")[3] || "").toLowerCase(); } catch (e) {}
	}
	const liveEntry = { sock: serverSock, ib: 0, id: () => validUUID, name: () => username };
	LIVE_SOCKETS.add(liveEntry);
	const dropLive = () => { LIVE_SOCKETS.delete(liveEntry); };
	serverSock.addEventListener("close", dropLive);
	serverSock.addEventListener("error", dropLive);
	let targetDns = "8.8.4.4";
	let targetDoh = "https://cloudflare-dns.com/dns-query";
	function addBytes(bytes) {
		if (bytes <= 0) return;
		if (!username) {
			uncountedBytes += bytes;
			return;
		}
		if (uncountedBytes > 0) {
			bytes += uncountedBytes;
			uncountedBytes = 0;
		}
		let current = GLOBAL_TRAFFIC_CACHE.get(username) || 0;
		GLOBAL_TRAFFIC_CACHE.set(username, current + bytes);
		GLOBAL_LAST_ACTIVE_WRITE.set(username, Date.now());
		if (GLOBAL_WRITE_LOCK.get(username)) return;
		let lastDbWrite = GLOBAL_LAST_DB_WRITE.get(username) || 0;
		let now = Date.now();
		let thresholdBytes = 500 * 1024 * 1024;
		if ((current >= thresholdBytes && now - lastDbWrite > 180000) || (current > 0 && now - lastDbWrite > 900000)) {
			GLOBAL_WRITE_LOCK.set(username, true);
			let toCommit = GLOBAL_TRAFFIC_CACHE.get(username) || 0;
			let toCommitReq = USER_REQ_CACHE.get(username) || 0;
			if (toCommit <= 0 && toCommitReq <= 0) {
				GLOBAL_WRITE_LOCK.set(username, false);
				return;
			}
			GLOBAL_TRAFFIC_CACHE.set(username, (GLOBAL_TRAFFIC_CACHE.get(username) || 0) - toCommit);
			USER_REQ_CACHE.set(username, (USER_REQ_CACHE.get(username) || 0) - toCommitReq);
			GLOBAL_LAST_DB_WRITE.set(username, now);
			let deltaGb = toCommit / (1024 * 1024 * 1024);
			let writeTask = async () => {
				try {
					await d1Retry(() => env.DB.prepare("UPDATE users SET used_gb = used_gb + ?, lifetime_used_gb = lifetime_used_gb + ?, used_req = used_req + ?, last_active = ? WHERE username = ?").bind(deltaGb, deltaGb, toCommitReq, now, username).run());
				} catch (e) {
					console.error(e.message);
					GLOBAL_TRAFFIC_CACHE.set(username, (GLOBAL_TRAFFIC_CACHE.get(username) || 0) + toCommit);
					USER_REQ_CACHE.set(username, (USER_REQ_CACHE.get(username) || 0) + toCommitReq);
				} finally {
					GLOBAL_WRITE_LOCK.set(username, false);
				}
			};
			if (ctx) ctx.waitUntil(writeTask());
			else writeTask();
		}
	}
	let isOfflineSet = false;
	let hasCountedAsActive = false;
	const setOffline = () => {
		// اسلات کانکشن ایزوله حتماً آزاد بشه (اگه event بسته‌شدن نیومد، شمارنده برای همیشه بالا می‌موند و بعد از ۳۰۰ کانکشن همه ۵۰۳ می‌گرفتن)
		releaseIsolateSlot();
		if (isOfflineSet) return;
		isOfflineSet = true;
		const uname = username;
		if (!uname) return;
		let activeCount = ACTIVE_CONNECTIONS_COUNT.get(uname) || 0;
		if (hasCountedAsActive) {
			activeCount = Math.max(0, activeCount - 1);
			const ipLeft = untrackActiveIp(uname, clientIP);
			if (ipLeft <= 0) scheduleIpRemoval(env, ctx, uname, validUUID, clientIP);
		}
		if (activeCount <= 0) {
			ACTIVE_CONNECTIONS_COUNT.delete(uname);
			let cachedBytes = GLOBAL_TRAFFIC_CACHE.get(uname) || 0;
			let cachedReqs = USER_REQ_CACHE.get(uname) || 0;
			const nowOff = Date.now();
			const lastTrafficWrite = GLOBAL_LAST_DB_WRITE.get(uname) || 0;
			// مثل Source.js: با هر آروم شدن کاربر نمی‌نویسیم؛ فقط اگه حجم/ریکوئست کش‌شده به حد رسیده یا مدت زیادی گذشته
			const shouldCommit = (cachedBytes >= 20 * 1024 * 1024) || (nowOff - lastTrafficWrite > 600000) || (cachedReqs >= 20);
			if (shouldCommit && (cachedBytes > 0 || cachedReqs > 0) && !GLOBAL_WRITE_LOCK.get(uname)) {
				GLOBAL_WRITE_LOCK.set(uname, true);
				GLOBAL_LAST_DB_WRITE.set(uname, nowOff);
				GLOBAL_TRAFFIC_CACHE.set(uname, (GLOBAL_TRAFFIC_CACHE.get(uname) || 0) - cachedBytes);
				USER_REQ_CACHE.set(uname, (USER_REQ_CACHE.get(uname) || 0) - cachedReqs);
				const deltaGb = cachedBytes / (1024 * 1024 * 1024);
				const writeTask = async () => {
					try {
						await d1Retry(() => env.DB.prepare("UPDATE users SET used_gb = used_gb + ?, lifetime_used_gb = lifetime_used_gb + ?, used_req = used_req + ? WHERE username = ?").bind(deltaGb, deltaGb, cachedReqs, uname).run());
					} catch (e) {
						console.error(e.message);
						GLOBAL_TRAFFIC_CACHE.set(uname, (GLOBAL_TRAFFIC_CACHE.get(uname) || 0) + cachedBytes);
						USER_REQ_CACHE.set(uname, (USER_REQ_CACHE.get(uname) || 0) + cachedReqs);
					} finally {
						GLOBAL_WRITE_LOCK.delete(uname);
						GLOBAL_LAST_ACTIVE_WRITE.delete(uname);
					}
				};
				if (ctx) {
					ctx.waitUntil(writeTask());
				} else {
					writeTask();
				}
			} else {
				GLOBAL_LAST_ACTIVE_WRITE.delete(uname);
			}
		} else {
			ACTIVE_CONNECTIONS_COUNT.set(uname, activeCount);
		}
	};
	let heartbeat;
	const runHeartbeat = async () => {
		if (serverSock.readyState === WebSocket.OPEN) {
			try {
				serverSock.send(new Uint8Array(0));
				if (!validUUID || !username) {
					heartbeat = setTimeout(runHeartbeat, Math.floor(Math.random() * 5000) + 20000);
					return;
				}
				if (!(await isConnStillValid(env, validUUID, connPathKey, liveEntry.ib))) {
					clearTimeout(heartbeat);
					closeSocketQuietly(serverSock);
					return;
				}
				const nowTime = Date.now();
				const hbKey = username + "_hb_" + (clientIP || "");
				const lastCheck = GLOBAL_HB_CHECK.get(hbKey) || 0;
				// قبلاً هر ۲۰ ثانیه برای هر آی‌پیِ هر کاربر یه SELECT+UPDATE؛ الان هر ۲ دقیقه (ضربان keep-alive همچنان هر ~۲۰ ثانیه‌ست)
				if (nowTime - lastCheck >= 120000) {
					GLOBAL_HB_CHECK.set(hbKey, nowTime);
					const user = await d1Retry(() => env.DB.prepare("SELECT is_active, limit_gb, used_gb, limit_req, used_req, expiry_days, created_at, first_connection_time, ip_limit, active_ips FROM users WHERE uuid = ?").bind(validUUID).first(), 2);
					let isExpired = false;
					let isIpLimitExpired = false;
					let updatedActiveIps = null;
					if (!user || user.is_active === 0) {
						isExpired = true;
					} else {
						const liveGbHb = (user.used_gb || 0) + ((GLOBAL_TRAFFIC_CACHE.get(username) || 0) / (1024 * 1024 * 1024));
						if (user.limit_gb && liveGbHb >= user.limit_gb) isExpired = true;
						if (user.limit_req && user.used_req + (USER_REQ_CACHE.get(username) || 0) >= user.limit_req) isExpired = true;
						if (user.expiry_days && user.created_at) {
							const expiryDate = user.first_connection_time ? new Date(user.first_connection_time + user.expiry_days * 86400000) : new Date(new Date(user.created_at).getTime() + user.expiry_days * 86400000);
							if (nowTime > expiryDate.getTime()) isExpired = true;
						}
						if (!isExpired && clientIP && clientIP !== "unknown") {
							let activeIps = {};
							try {
								activeIps = JSON.parse(user.active_ips || "{}");
							} catch (e) {}
							let hasChanges = false;
							for (const [ip, data] of Object.entries(activeIps)) {
								const lastSeen = data && typeof data === "object" ? data.timestamp : data;
							// رکورد آی‌پیِ همین اتصال زنده هیچ‌وقت به‌خاطر کهنگی پاک نمی‌شه (قبلاً بعد ۲۰ ثانیه پاک می‌شد و اتصال بسته می‌شد)
								if (ip !== clientIP && nowTime - lastSeen > 180000) {
									delete activeIps[ip];
									hasChanges = true;
								}
							}
							if (!activeIps[clientIP]) {
								// اتصال هنوز زنده‌ست ولی رکوردش پریده (تداخل نوشتن‌ها)؛ اگه جا باشه دوباره ثبتش می‌کنیم، وگرنه سقف آی‌پی اعمال می‌شه
								if (user.ip_limit && user.ip_limit > 0 && Object.keys(activeIps).length >= user.ip_limit) {
									isIpLimitExpired = true;
								} else {
									activeIps[clientIP] = { timestamp: nowTime, count: 1 };
									hasChanges = true;
								}
							} else {
								const sortedIps = Object.keys(activeIps).sort((a, b) => {
									const tA = typeof activeIps[a] === "object" ? activeIps[a].timestamp : activeIps[a];
									const tB = typeof activeIps[b] === "object" ? activeIps[b].timestamp : activeIps[b];
									return tB - tA;
								});
								if (user.ip_limit && user.ip_limit > 0 && sortedIps.indexOf(clientIP) >= user.ip_limit) {
									isIpLimitExpired = true;
								} else {
									// «آخرین زمان دیده‌شدن» این آی‌پی رو فقط وقتی داره کهنه می‌شه تازه می‌کنیم (تا اتصال طولانی قطع نشه، ولی بی‌دلیل ننویسیم)
									const curData = activeIps[clientIP];
									const curSeen = typeof curData === "object" ? curData.timestamp : curData;
									if (nowTime - curSeen > 100000) {
										if (typeof curData === "object") {
											curData.timestamp = nowTime;
										} else {
											activeIps[clientIP] = { timestamp: nowTime, count: 1 };
										}
										hasChanges = true;
									}
								}
							}
							if (hasChanges || isIpLimitExpired) updatedActiveIps = JSON.stringify(activeIps);
						}
					}
					if (isExpired) {
						await env.DB.prepare("UPDATE users SET is_active = 0, last_active = 0 WHERE uuid = ?").bind(validUUID).run();
						clearTimeout(heartbeat);
						closeSocketQuietly(serverSock);
						return;
					}
					if (isIpLimitExpired) {
						clearTimeout(heartbeat);
						closeSocketQuietly(serverSock);
						return;
					}
					if (updatedActiveIps !== null) {
						GLOBAL_IP_WRITE_TS.set(username, nowTime);
						await env.DB.prepare("UPDATE users SET last_active = ?, active_ips = ? WHERE username = ?").bind(nowTime, updatedActiveIps, username).run();
					} else if (nowTime - (GLOBAL_IP_WRITE_TS.get(username) || 0) >= 900000) {
						GLOBAL_IP_WRITE_TS.set(username, nowTime);
						await env.DB.prepare("UPDATE users SET last_active = ? WHERE username = ?").bind(nowTime, username).run();
					}
				}
			} catch (e) {}
			heartbeat = setTimeout(runHeartbeat, Math.floor(Math.random() * 5000) + 20000);
		} else {
			clearTimeout(heartbeat);
		}
	};
	heartbeat = setTimeout(runHeartbeat, Math.floor(Math.random() * 5000) + 20000);
	let remoteConnWrapper = { socket: null, connectingPromise: null, retryConnect: null };
	let reqUUID = null;
	let isHeaderParsed = false;
	let isHeaderParsing = false;
	let isDnsQuery = false;
	let chunkBuffer = new Uint8Array(0);
	let uncountedBytes = 0;
	let wsChain = Promise.resolve();
	let wsStopped = false,
		wsFailed = false,
		wsFinished = false;
	let wsQueueBytes = 0,
		wsQueueItems = 0;
	let currentSocketWriter = null,
		activeRemoteWriter = null;
	const releaseRemoteWriter = () => {
		if (activeRemoteWriter) {
			try {
				activeRemoteWriter.releaseLock();
			} catch (e) {}
			activeRemoteWriter = null;
		}
		currentSocketWriter = null;
	};
	const getRemoteWriter = () => {
		const s = remoteConnWrapper.socket;
		if (!s) return null;
		if (s !== currentSocketWriter) {
			releaseRemoteWriter();
			currentSocketWriter = s;
			activeRemoteWriter = s.writable.getWriter();
		}
		return activeRemoteWriter;
	};
	const upstreamQueue = createUpstreamQueue({
		getWriter: getRemoteWriter,
		releaseWriter: releaseRemoteWriter,
		retryConnect: async () => {
			if (typeof remoteConnWrapper.retryConnect === "function") {
				await remoteConnWrapper.retryConnect();
			}
		},
		closeConnection: () => {
			try {
				remoteConnWrapper.socket?.close();
			} catch (e) {}
			closeSocketQuietly(serverSock);
		},
		name: "vIeesWSQueue",
	});
	let hasRemoteWriteSucceeded = false;
	const writeToRemote = async (chunk, allowRetry = true) => {
		// بعد از اولین نوشتن موفق روی سوکت مقصد، retry خودکار رو خاموش می‌کنیم: عوض کردن بی‌صدای
		// سوکت TCP وسط یه آپلود بزرگ (که میلیون‌ها بایتش قبلاً رفته)، از دید سرور مقصد یعنی یه
		// کانکشن کاملاً متفاوت و session سطح بالا (TLS/HTTP) خراب می‌شه؛ بهتره خطای واقعی تمیز باشه.
		const effectiveAllowRetry = allowRetry && !hasRemoteWriteSucceeded;
		const result = await upstreamQueue.write(chunk, effectiveAllowRetry);
		if (result === true) hasRemoteWriteSucceeded = true;
		return result;
	};
	const processWsMessage = async (chunk) => {
		const bytes = chunk.byteLength || 0;
		addBytes(bytes);
		if (isDnsQuery) {
			await forwardvIeesUDP(chunk, serverSock, null, addBytes, targetDns);
			return;
		}
		if (isHeaderParsed) {
			if (remoteConnWrapper.connectingPromise) {
				await remoteConnWrapper.connectingPromise;
			}
			await writeToRemote(chunk);
			return;
		}
		if (!isHeaderParsed) {
			chunkBuffer = concatBytes(chunkBuffer, chunk);
			// تشخیص پروتکل بدون هیچ ریسکی برای مسیر VLESS فعلی: کلاینت‌های واقعی VLESS
			// همیشه بایت اول رو ورژن (۰) می‌فرستن. اگه بایت اول صفر نبود، یا تروجانه
			// (۵۶ کاراکتر hex پسورد + CRLF) یا یه هدر ناشناخته که قبلاً هم همینجا با
			// شکست extractUUIDFromvIees یا addrType نامعتبر بسته می‌شد؛ پس این شاخه‌ی
			// جدید فقط ترافیکی رو می‌گیره که قبلاً هم موفق نمی‌شد.
			if (chunkBuffer.byteLength > 0 && chunkBuffer[0] !== 0) {
				if (chunkBuffer.byteLength < 58) return;
				let isHexHash = true;
				for (let i = 0; i < 56; i++) {
					const b = chunkBuffer[i];
					if (!((b >= 0x30 && b <= 0x39) || (b >= 0x61 && b <= 0x66))) {
						isHexHash = false;
						break;
					}
				}
				if (isHexHash && chunkBuffer[56] === 0x0d && chunkBuffer[57] === 0x0a) {
					await processTrojanMessage();
					return;
				}
				serverSock.close();
				return;
			}
			if (chunkBuffer.byteLength < 24) return;
			let optLen = chunkBuffer[17];
			let requiredLen = 18 + optLen + 4;
			if (chunkBuffer.byteLength < requiredLen) return;
			let addrType = chunkBuffer[18 + optLen + 3];
			if (addrType === 1) {
				requiredLen += 4;
			} else if (addrType === 2) {
				requiredLen += 1;
				if (chunkBuffer.byteLength < requiredLen) return;
				requiredLen += chunkBuffer[18 + optLen + 4];
			} else if (addrType === 3) {
				requiredLen += 16;
			} else {
				serverSock.close();
				return;
			}
			if (chunkBuffer.byteLength < requiredLen) return;
			if (isHeaderParsing) return;
			isHeaderParsing = true;
			reqUUID = extractUUIDFromvIees(chunkBuffer);
			if (!reqUUID) {
				serverSock.close();
				return;
			}
			// UDP غیر-DNS (مثل QUIC/HTTP3 اینستاگرام) روی این بستر عبور داده نمی‌شه؛ همین‌جا و قبل از هر کوئری D1،
			// ثبت آی‌پی و شمارش ریکوئست بسته می‌شه (قبلاً هر تلاش QUIC یه SELECT + آپدیت دیتابیس و یک ریکوئست حساب می‌شد)
			if (chunkBuffer[18 + optLen] === 2 && ((chunkBuffer[19 + optLen] << 8) | chunkBuffer[20 + optLen]) !== 53) {
				serverSock.close();
				return;
			}
			let user = null;
			try {
				user = await getCachedUserRow(env, "SELECT * FROM users WHERE uuid = ? COLLATE NOCASE", reqUUID);
			} catch (e) {}
			if (!user) {
				serverSock.close();
				return;
			}
			reqUUID = user.uuid;
			{
				const rz = await resolveInboundForConn(env, user, request);
				if (rz.denied) {
					serverSock.close();
					return;
				}
				user = rz.eff;
				liveEntry.ib = rz.ibId;
			}
			if (!getUserProtocols(user).vless) {
				serverSock.close();
				return;
			}
			if (request) {
				const reqUrl = new URL(request.url);
				// پیشوند بعد از /stream/ هرچی باشه قبول می‌شه؛ فقط کلید کاربر (بخش آخر uuid) باید تو مسیر باشه.
				// (قبلاً پیشوند ثابت بود و کانفیگ‌های قدیمی/ساب‌های کش‌شده‌ی کلاینت با پیشوند فرق داشتن → بسته می‌شدن)
				const pathKey = getUserPathKey(user).toLowerCase();
				const pathOk = /^\/stream\/[^\/]+\//.test(reqUrl.pathname) && reqUrl.pathname.toLowerCase().split("/")[3] === pathKey;
				if (!pathOk) {
					serverSock.close();
					return;
				}
			}
			username = user.username;
			validUUID = reqUUID;
			// اگه کاربر روی «شمارش انقضا از اولین اتصال» تنظیم شده و این اولین بارشه که وصل می‌شه،
			// همین الان first_connection_time رو ثبت می‌کنیم تا محاسبه‌ی انقضا از این لحظه شروع بشه، نه از created_at.
			if (user.start_on_first_connect === 1 && !user.first_connection_time && !GLOBAL_WRITE_LOCK.get(reqUUID + "_first_conn")) {
				GLOBAL_WRITE_LOCK.set(reqUUID + "_first_conn", true);
				const firstConnectNow = Date.now();
				user.first_connection_time = firstConnectNow;
				const firstConnTask = async () => {
					try {
						await env.DB.prepare("UPDATE users SET first_connection_time = ? WHERE uuid = ?").bind(firstConnectNow, reqUUID).run();
					} catch (e) {}
				};
				if (ctx) ctx.waitUntil(firstConnTask());
				else firstConnTask();
			}
			let currentReqs = USER_REQ_CACHE.get(username) || 0;
			USER_REQ_CACHE.set(username, currentReqs + 1);
			if (!GLOBAL_TRAFFIC_CACHE.has(username)) {
				GLOBAL_TRAFFIC_CACHE.set(username, 0);
			}
			if (isOfflineSet || serverSock.readyState !== WebSocket.OPEN) {
				return;
			}
			if (user.is_active === 0) {
				serverSock.close();
				return;
			}
			if (user.limit_gb && (user.used_gb || 0) + ((GLOBAL_TRAFFIC_CACHE.get(user.username) || 0) / (1024 * 1024 * 1024)) >= user.limit_gb) {
				serverSock.close();
				return;
			}
			if (user.limit_req && user.used_req + (USER_REQ_CACHE.get(username) || 0) > user.limit_req) {
				serverSock.close();
				return;
			}
			if (user.expiry_days && user.created_at) {
				const created = new Date(user.created_at);
				const expiryDate = user.first_connection_time ? new Date(user.first_connection_time + user.expiry_days * 24 * 60 * 60 * 1000) : new Date(created.getTime() + user.expiry_days * 24 * 60 * 60 * 1000);
				if (new Date() > expiryDate) {
					try {
						await env.DB.prepare("UPDATE users SET is_active = 0, last_active = 0 WHERE uuid = ?").bind(reqUUID).run();
					} catch (e) {}
					serverSock.close();
					return;
				}
			}
			if (user.block_porn === 1 && user.block_ads === 1) {
				targetDns = "94.140.14.15";
				targetDoh = "https://family.adguard-dns.com/dns-query";
			} else if (user.block_porn === 1) {
				targetDns = "1.1.1.3";
				targetDoh = "https://family.cloudflare-dns.com/dns-query";
			} else if (user.block_ads === 1) {
				targetDns = "94.140.14.14";
				targetDoh = "https://dns.adguard-dns.com/dns-query";
			}
			if (clientIP && clientIP !== "unknown") {
				let activeIps = {};
				try {
					activeIps = JSON.parse(user.active_ips || "{}");
				} catch (e) {}
				const now = Date.now();
				for (const [ip, data] of Object.entries(activeIps)) {
					const lastSeen = data && typeof data === "object" ? data.timestamp : data;
					if (now - lastSeen > 180000) delete activeIps[ip];
				}
				let isNewIp = false;
				if (!activeIps[clientIP]) {
					const sortedIps = Object.keys(activeIps);
					if (user.ip_limit && user.ip_limit > 0 && sortedIps.length >= user.ip_limit) {
						serverSock.close();
						return;
					}
					activeIps[clientIP] = { timestamp: now, count: 1 };
					isNewIp = true;
				} else {
					if (typeof activeIps[clientIP] === "object") {
						activeIps[clientIP].timestamp = now;
						activeIps[clientIP].count = (activeIps[clientIP].count || 0) + 1;
					} else {
						activeIps[clientIP] = { timestamp: now, count: 1 };
					}
				}
				const lastIpWrite = GLOBAL_IP_WRITE_TS.get(username) || 0;
				if (isNewIp || now - lastIpWrite > 900000) {
					GLOBAL_LAST_ACTIVE_WRITE.set(username, now);
					GLOBAL_IP_WRITE_TS.set(username, now);
					const updateTask = async () => {
						try {
							await env.DB.prepare("UPDATE users SET active_ips = ?, last_active = ? WHERE uuid = ?").bind(JSON.stringify(activeIps), now, reqUUID).run();
						} catch (e) {}
					};
					if (ctx) ctx.waitUntil(updateTask());
					else updateTask();
				}
			}
			isHeaderParsed = true;
			let activeCount = ACTIVE_CONNECTIONS_COUNT.get(username) || 0;
			ACTIVE_CONNECTIONS_COUNT.set(username, activeCount + 1);
			hasCountedAsActive = true;
			trackActiveIp(username, clientIP);
			GLOBAL_LAST_ACTIVE_WRITE.set(username, Date.now());
			try {
				let offset = 17;
				const optLen = chunkBuffer[offset++];
				offset += optLen;
				const cmd = chunkBuffer[offset++];
				const port = (chunkBuffer[offset++] << 8) | chunkBuffer[offset++];
				const addrType = chunkBuffer[offset++];
				let addr = "";
				if (addrType === 1) {
					addr = `${chunkBuffer[offset++]}.${chunkBuffer[offset++]}.${chunkBuffer[offset++]}.${chunkBuffer[offset++]}`;
				} else if (addrType === 2) {
					const domainLen = chunkBuffer[offset++];
					addr = TEXT_DECODER.decode(chunkBuffer.slice(offset, offset + domainLen));
					offset += domainLen;
				} else if (addrType === 3) {
					const v6 = [];
					for (let i = 0; i < 8; i++) {
						v6.push(((chunkBuffer[offset++] << 8) | chunkBuffer[offset++]).toString(16));
					}
					addr = v6.join(":");
				}
				const rawData = chunkBuffer.slice(offset);
				const respHeader = new Uint8Array([chunkBuffer[0], 0]);
				if ((user.block_ads === 1 || user.block_porn === 1) && addrType === 2 && port !== 53) {
					try {
						const dnsCheck = await dohQuery(addr, "A", targetDoh);
						const isBlocked = dnsCheck.some((r) => r.data === "0.0.0.0" || r.data === "::" || r.data === "176.103.130.130");
						if (isBlocked) {
							serverSock.close();
							return;
						}
						const resolvedRecord = dnsCheck.find((r) => r.type === 1 || r.type === 28);
						if (resolvedRecord && resolvedRecord.data) {
							addr = resolvedRecord.data;
						}
					} catch (e) {}
				}
				if (cmd === 2) {
					if (port === 53) {
						isDnsQuery = true;
						await forwardvIeesUDP(rawData, serverSock, respHeader, addBytes, targetDns);
					} else {
						serverSock.close();
					}
					return;
				}
				if (port === 25 || port === 22 || /^(0\.|127\.|10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[0-1])\.|169\.254\.|localhost$|::1|::ffff:|fd[0-9a-f]{2}:|fe80:)/i.test(addr)) {
					serverSock.close();
					return;
				}
				// جدید: مقصد IPv6 فقط اگه برای این کاربر توی تنظیمات فعال شده باشه اجازه‌ی اتصال داره
				if (isIPv6Literal(addr) && !(user && user.user_ipv6_enabled === 1)) {
					serverSock.close();
					return;
				}
				const connectTCP = async (dataPayload = null, useFallback = true) => {
					if (remoteConnWrapper.connectingPromise) {
						await remoteConnWrapper.connectingPromise;
						return;
					}
					const task = (async () => {
						let s = null;
						const socks5 = getSelectedUserProxy(user?.user_socks5, request);
						if (socks5) {
							try {
								s = await connectProxy(socks5, addr, port, dataPayload);
							} catch (proxyErr) {
								if (user.auto_rotate_user_proxy === 1) {
									const replaceTask = replaceBrokenProxy(user.username, env, socks5, user.__ibId || 0);
									if (ctx) ctx.waitUntil(replaceTask);
									else replaceTask.catch(() => {});
								}
								throw proxyErr;
							}
						} else {
							try {
								s = await connectDirect(addr, port, dataPayload, targetDoh);
							} catch (directErr) {
								if (useFallback && proxyIP) {
									/* اتصال مستقیم شکست خورد؛ روی proxyIP ثابتی که تو تنظیمات پنل انتخاب شده retry می‌کنیم
									   (همون مکانیزم کشور/آی‌پی ثابت — بدون دست‌زدن به مسیر socks5 کاربر) */
									s = await connectDirect(proxyIP, port, dataPayload, targetDoh);
								} else if (useFallback && directErr && directErr.connectPhase) {
									try {
										s = await connectDirect(addr, port, dataPayload, targetDoh);
									} catch (retryErr) {
										throw directErr;
									}
								} else {
									throw directErr;
								}
							}
						}
						remoteConnWrapper.socket = s;
						s.closed.catch(() => {}).finally(() => closeSocketQuietly(serverSock));
						connectStreams(s, serverSock, respHeader, null, addBytes);
					})();
					remoteConnWrapper.connectingPromise = task;
					try {
						await task;
					} finally {
						if (remoteConnWrapper.connectingPromise === task) {
							remoteConnWrapper.connectingPromise = null;
						}
					}
				};
				remoteConnWrapper.retryConnect = async () => connectTCP(null, false);
				await connectTCP(rawData, true);
			} catch (e) {
				serverSock.close();
			}
		}
	};
	// پارسر مستقل تروجان: کاملاً جدا از منطق VLESS بالا نوشته شده تا هیچ ریسکی برای
	// اون مسیر نداشته باشه. فقط وقتی صدا زده می‌شه که تشخیص پروتکل (بایت اول != ۰)
	// از قبل توی processWsMessage انجام و تأیید شده.
	const processTrojanMessage = async () => {
		if (isHeaderParsing) return;
		isHeaderParsing = true;
		const passHash = TEXT_DECODER.decode(chunkBuffer.slice(0, 56));
		let user = null;
		try {
			user = await getCachedUserRow(env, "SELECT * FROM users WHERE trojan_hash = ?", passHash);
		} catch (e) {}
		if (!user) {
			serverSock.close();
			return;
		}
		if (request) {
			let trojanPathOk = false;
			try {
				const rp = new URL(request.url).pathname;
				trojanPathOk = /^\/stream\/[^\/]+\//.test(rp) && rp.toLowerCase().split("/")[3] === getUserPathKey(user).toLowerCase();
			} catch (e) {}
			if (!trojanPathOk) {
				serverSock.close();
				return;
			}
		}
		{
			const rz = await resolveInboundForConn(env, user, request);
			if (rz.denied) {
				serverSock.close();
				return;
			}
			user = rz.eff;
			liveEntry.ib = rz.ibId;
		}
		if (!getUserProtocols(user).trojan) {
			serverSock.close();
			return;
		}
		let offset = 58;
		if (chunkBuffer.byteLength < offset + 2) {
			isHeaderParsing = false;
			return;
		}
		const cmd = chunkBuffer[offset++];
		const addrType = chunkBuffer[offset++];
		let addr = "";
		if (addrType === 1) {
			if (chunkBuffer.byteLength < offset + 4) {
				isHeaderParsing = false;
				return;
			}
			addr = `${chunkBuffer[offset++]}.${chunkBuffer[offset++]}.${chunkBuffer[offset++]}.${chunkBuffer[offset++]}`;
		} else if (addrType === 3) {
			if (chunkBuffer.byteLength < offset + 1) {
				isHeaderParsing = false;
				return;
			}
			const domainLen = chunkBuffer[offset++];
			if (chunkBuffer.byteLength < offset + domainLen) {
				isHeaderParsing = false;
				return;
			}
			addr = TEXT_DECODER.decode(chunkBuffer.slice(offset, offset + domainLen));
			offset += domainLen;
		} else if (addrType === 4) {
			if (chunkBuffer.byteLength < offset + 16) {
				isHeaderParsing = false;
				return;
			}
			const v6 = [];
			for (let i = 0; i < 8; i++) {
				v6.push(((chunkBuffer[offset++] << 8) | chunkBuffer[offset++]).toString(16));
			}
			addr = v6.join(":");
		} else {
			serverSock.close();
			return;
		}
		if (chunkBuffer.byteLength < offset + 4) {
			isHeaderParsing = false;
			return;
		}
		const port = (chunkBuffer[offset++] << 8) | chunkBuffer[offset++];
		if (chunkBuffer[offset] !== 0x0d || chunkBuffer[offset + 1] !== 0x0a) {
			serverSock.close();
			return;
		}
		offset += 2;
		const rawData = chunkBuffer.slice(offset);
		if (user.is_active === 0) {
			serverSock.close();
			return;
		}
		if (user.limit_gb && (user.used_gb || 0) + ((GLOBAL_TRAFFIC_CACHE.get(user.username) || 0) / (1024 * 1024 * 1024)) >= user.limit_gb) {
			serverSock.close();
			return;
		}
		if (user.limit_req && user.used_req >= user.limit_req) {
			serverSock.close();
			return;
		}
		if (user.expiry_days && user.created_at) {
			const created = new Date(user.created_at);
			const expiryDate = user.first_connection_time ? new Date(user.first_connection_time + user.expiry_days * 24 * 60 * 60 * 1000) : new Date(created.getTime() + user.expiry_days * 24 * 60 * 60 * 1000);
			if (new Date() > expiryDate) {
				try {
					await env.DB.prepare("UPDATE users SET is_active = 0, last_active = 0 WHERE uuid = ?").bind(user.uuid).run();
				} catch (e) {}
				serverSock.close();
				return;
			}
		}
		if (port === 25 || port === 22 || /^(0\.|127\.|10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[0-1])\.|169\.254\.|localhost$|::1|::ffff:|fd[0-9a-f]{2}:|fe80:)/i.test(addr)) {
			serverSock.close();
			return;
		}
		// جدید: مقصد IPv6 فقط اگه برای این کاربر توی تنظیمات فعال شده باشه اجازه‌ی اتصال داره
		if (isIPv6Literal(addr) && !(user && user.user_ipv6_enabled === 1)) {
			serverSock.close();
			return;
		}
		username = user.username;
		validUUID = user.uuid || null;
		if (user.start_on_first_connect === 1 && !user.first_connection_time && !GLOBAL_WRITE_LOCK.get(user.uuid + "_first_conn")) {
			GLOBAL_WRITE_LOCK.set(user.uuid + "_first_conn", true);
			const firstConnectNow = Date.now();
			const firstConnTask = async () => {
				try {
					await env.DB.prepare("UPDATE users SET first_connection_time = ? WHERE uuid = ?").bind(firstConnectNow, user.uuid).run();
				} catch (e) {}
			};
			if (ctx) ctx.waitUntil(firstConnTask());
			else firstConnTask();
		}
		let currentReqs = USER_REQ_CACHE.get(username) || 0;
		USER_REQ_CACHE.set(username, currentReqs + 1);
		if (!GLOBAL_TRAFFIC_CACHE.has(username)) {
			GLOBAL_TRAFFIC_CACHE.set(username, 0);
		}
		isHeaderParsed = true;
		let activeCount = ACTIVE_CONNECTIONS_COUNT.get(username) || 0;
		ACTIVE_CONNECTIONS_COUNT.set(username, activeCount + 1);
		hasCountedAsActive = true;
		trackActiveIp(username, clientIP);
		GLOBAL_LAST_ACTIVE_WRITE.set(username, Date.now());
		const trojanConnectTCP = async (dataPayload = null) => {
			if (remoteConnWrapper.connectingPromise) {
				await remoteConnWrapper.connectingPromise;
				return;
			}
			const task = (async () => {
				let s = null;
				const socks5 = getSelectedUserProxy(user?.user_socks5, request);
				if (socks5) {
					try {
						s = await connectProxy(socks5, addr, port, dataPayload);
					} catch (proxyErr) {
						if (user.auto_rotate_user_proxy === 1) {
							const replaceTask = replaceBrokenProxy(user.username, env, socks5, user.__ibId || 0);
							if (ctx) ctx.waitUntil(replaceTask);
							else replaceTask.catch(() => {});
						}
						throw proxyErr;
					}
				} else {
					try {
						s = await connectDirect(addr, port, dataPayload, targetDoh);
					} catch (directErr) {
						if (proxyIP) {
							s = await connectDirect(proxyIP, port, dataPayload, targetDoh);
						} else {
							throw directErr;
						}
					}
				}
				remoteConnWrapper.socket = s;
				s.closed.catch(() => {}).finally(() => closeSocketQuietly(serverSock));
				// تروجان برخلاف VLESS هیچ هدر پاسخی جلوی دیتا نمی‌ذاره؛ respHeader اینجا null‌ه.
				connectStreams(s, serverSock, null, null, addBytes);
			})();
			remoteConnWrapper.connectingPromise = task;
			try {
				await task;
			} finally {
				if (remoteConnWrapper.connectingPromise === task) {
					remoteConnWrapper.connectingPromise = null;
				}
			}
		};
		remoteConnWrapper.retryConnect = async () => trojanConnectTCP(null);
		try {
			await trojanConnectTCP(rawData);
		} catch (e) {
			serverSock.close();
		}
	};
	const handleWsError = (err) => {
		if (wsFailed) return;
		wsFailed = true;
		wsStopped = true;
		clearTimeout(heartbeat);
		wsQueueBytes = 0;
		wsQueueItems = 0;
		upstreamQueue.clear();
		releaseRemoteWriter();
		closeSocketQuietly(serverSock);
		setOffline();
	};
	const pushToChain = (task) => {
		wsChain = wsChain.then(task).catch(handleWsError);
	};
	serverSock.addEventListener("message", (event) => {
		if (wsStopped || wsFailed) return;
		if (typeof event.data === "string") return;
		const size = event.data.byteLength || 0;
		const nextBytes = wsQueueBytes + size;
		const nextItems = wsQueueItems + 1;
		if (nextBytes > UPSTREAM_QUEUE_MAX_BYTES || nextItems > UPSTREAM_QUEUE_MAX_ITEMS) {
			handleWsError(new Error("ws queue overflow"));
			return;
		}
		wsQueueBytes = nextBytes;
		wsQueueItems = nextItems;
		pushToChain(async () => {
			wsQueueBytes = Math.max(0, wsQueueBytes - size);
			wsQueueItems = Math.max(0, wsQueueItems - 1);
			if (wsFailed) return;
			await processWsMessage(event.data);
		});
	});
	serverSock.addEventListener("close", () => {
		clearTimeout(heartbeat);
		closeSocketQuietly(serverSock);
		setOffline();
		if (wsFinished) return;
		wsFinished = true;
		wsStopped = true;
		pushToChain(async () => {
			if (wsFailed) return;
			await upstreamQueue.awaitEmpty();
			releaseRemoteWriter();
		});
	});
	serverSock.addEventListener("error", (err) => {
		handleWsError(err);
	});
	return new Response(null, { status: 101, webSocket: clientSock });
}
let CF_USAGE_CACHE = null;
let CF_USAGE_LAST_FETCH = 0;
let CF_USAGE_CACHE_DATE = "";
async function getCfUsage(env) {
	if (!env.CF_API_TOKEN || !env.CF_ACCOUNT_ID) return { today: 0, total: 0, d1Reads: 0, d1Writes: 0 };
	const nowTime = Date.now();
	const todayStr = new Date().toISOString().split("T")[0];
	if (CF_USAGE_CACHE && (nowTime - CF_USAGE_LAST_FETCH < 15000) && CF_USAGE_CACHE_DATE === todayStr) {
		return CF_USAGE_CACHE;
	}
	try {
		const now = new Date();
		const startOfDay = new Date(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()).toISOString();
		const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();
		const q = `query {
	  viewer {
		accounts(filter: {accountTag: "${env.CF_ACCOUNT_ID}"}) {
		  today: workersInvocationsAdaptive(limit: 10, filter: {datetime_geq: "${startOfDay}"}) {
			sum { requests }
		  }
		  total: workersInvocationsAdaptive(limit: 10, filter: {datetime_geq: "${thirtyDaysAgo}"}) {
			sum { requests }
		  }
		  d1: d1AnalyticsAdaptiveGroups(limit: 10, filter: {datetime_geq: "${startOfDay}"}) {
			sum { rowsRead rowsWritten }
		  }
		}
	  }
	}`;
		const res = await fetch("https://api.cloudflare.com/client/v4/graphql", {
			method: "POST",
			headers: { Authorization: "Bearer " + env.CF_API_TOKEN, "Content-Type": "application/json" },
			body: JSON.stringify({ query: q }),
		});
		const j = await res.json();
		const acc = j?.data?.viewer?.accounts?.[0];
		const todayReqs = acc?.today?.[0]?.sum?.requests || 0;
		const totalReqs = acc?.total?.[0]?.sum?.requests || todayReqs;
		const d1Reads = acc?.d1?.[0]?.sum?.rowsRead || 0;
		const d1Writes = acc?.d1?.[0]?.sum?.rowsWritten || 0;
		CF_USAGE_CACHE = { today: todayReqs, total: totalReqs, d1Reads, d1Writes };
		CF_USAGE_LAST_FETCH = nowTime;
		CF_USAGE_CACHE_DATE = todayStr;
		return CF_USAGE_CACHE;
	} catch (e) {
		return CF_USAGE_CACHE || { today: 0, total: 0, d1Reads: 0, d1Writes: 0 };
	}
}
function isIPv4(value) {
	const parts = String(value || "").split(".");
	return parts.length === 4 && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) >= 0 && Number(part) <= 255);
}
function convertToUint8Array(data) {
	if (data instanceof Uint8Array) return data;
	if (data instanceof ArrayBuffer) return new Uint8Array(data);
	if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
	return new Uint8Array(data || 0);
}
/*
[1.
*/
function concatBytes(...chunkList) {
	if (chunkList.length === 2) {
		const a = convertToUint8Array(chunkList[0]);
		const b = convertToUint8Array(chunkList[1]);
		if (!a.byteLength) return b;
		if (!b.byteLength) return a;
		const merged = new Uint8Array(a.byteLength + b.byteLength);
		merged.set(a, 0);
		merged.set(b, a.byteLength);
		return merged;
	}
	const chunks = chunkList.map(convertToUint8Array);
	let total = 0;
	for (const c of chunks) total += c.byteLength;
	const result = new Uint8Array(total);
	let offset = 0;
	for (const c of chunks) {
		result.set(c, offset);
		offset += c.byteLength;
	}
	return result;
}
function closeSocketQuietly(socket) {
	try {
		if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CLOSING) {
			socket.close();
		}
	} catch (e) {}
}
async function dohQuery(domain, recordType, targetDoh = DOH_RESOLVER) {
	const cacheKey = `${domain}:${recordType}:${targetDoh}`;
	if (DNS_CACHE.has(cacheKey)) {
		const cached = DNS_CACHE.get(cacheKey);
		if (Date.now() < cached.expires) return cached.data;
		// کش منقضی شده (بعد از DNS_CACHE_TTL=۵ دقیقه): قبلاً همینجا منتظر یه DoH زنده‌ی جدید می‌موندیم
		// و همین باعث می‌شد دقیقاً هر ۵ دقیقه یه‌بار (مثلاً وسط پخش ریلز) یه اتصال جدید چند ثانیه گیر کنه.
		// حالا اگه جواب قبلی (هر چند کهنه) داریم، همونو فوری برمی‌گردونیم و رفرش واقعی رو پس‌زمینه انجام می‌دیم؛
		// دفعه‌ی بعد جواب تازه از قبل توی کشه.
		DNS_CACHE.delete(cacheKey);
		if (cached.data && cached.data.length > 0) {
			fetchDohFresh(domain, recordType, targetDoh, cacheKey).catch(() => {});
			return cached.data;
		}
	}
	return await fetchDohFresh(domain, recordType, targetDoh, cacheKey);
}
async function fetchDohFresh(domain, recordType, targetDoh, cacheKey) {
	let dohTimer = null;
	const cacheNegative = () => {
		if (DNS_CACHE.size >= DNS_CACHE_MAX_ENTRIES) {
			const oldestKey = DNS_CACHE.keys().next().value;
			if (oldestKey !== undefined) DNS_CACHE.delete(oldestKey);
		}
		DNS_CACHE.set(cacheKey, { data: [], expires: Date.now() + 30000 });
	};
	try {
		const typeMap = { A: 1, AAAA: 28 };
		const qtype = typeMap[recordType.toUpperCase()] || 1;
		const encodeDomain = (name) => {
			const parts = name.endsWith(".") ? name.slice(0, -1).split(".") : name.split(".");
			const bufs = [];
			for (const label of parts) {
				const enc = TEXT_ENCODER.encode(label);
				bufs.push(new Uint8Array([enc.length]), enc);
			}
			bufs.push(new Uint8Array([0]));
			return concatBytes(...bufs);
		};
		const qname = encodeDomain(domain);
		const query = new Uint8Array(12 + qname.length + 4);
		const qview = new DataView(query.buffer);
		qview.setUint16(0, crypto.getRandomValues(new Uint16Array(1))[0]);
		qview.setUint16(2, 0x0100);
		qview.setUint16(4, 1);
		query.set(qname, 12);
		qview.setUint16(12 + qname.length, qtype);
		qview.setUint16(12 + qname.length + 2, 1);
		// بدون تایم‌اوت، یک DoH کند/گیرکرده کل اتصال جدید رو معطل می‌کرد
		const dohAbort = new AbortController();
		dohTimer = setTimeout(() => dohAbort.abort(), 1500);
		const response = await fetch(targetDoh, {
			method: "POST",
			headers: {
				"Content-Type": "application/dns-message",
				Accept: "application/dns-message",
			},
			body: query,
			signal: dohAbort.signal,
		});
		if (!response.ok) {
			clearTimeout(dohTimer);
			cacheNegative();
			return [];
		}
		const buf = new Uint8Array(await response.arrayBuffer());
		clearTimeout(dohTimer);
		const dv = new DataView(buf.buffer);
		const qdcount = dv.getUint16(4);
		const ancount = dv.getUint16(6);
		const parseName = (pos) => {
			const labels = [];
			let p = pos,
				jumped = false,
				endPos = -1,
				safe = 128;
			while (p < buf.length && safe-- > 0) {
				const len = buf[p];
				if (len === 0) {
					if (!jumped) endPos = p + 1;
					break;
				}
				if ((len & 0xc0) === 0xc0) {
					if (!jumped) endPos = p + 2;
					p = ((len & 0x3f) << 8) | buf[p + 1];
					jumped = true;
					continue;
				}
				labels.push(TEXT_DECODER.decode(buf.slice(p + 1, p + 1 + len)));
				p += len + 1;
			}
			if (endPos === -1) endPos = p + 1;
			return [labels.join("."), endPos];
		};
		let offset = 12;
		for (let i = 0; i < qdcount; i++) {
			const [, end] = parseName(offset);
			offset = Number(end) + 4;
		}
		const answers = [];
		for (let i = 0; i < ancount && offset < buf.length; i++) {
			const [name, nameEnd] = parseName(offset);
			offset = Number(nameEnd);
			const type = dv.getUint16(offset);
			offset += 2;
			offset += 2;
			const ttl = dv.getUint32(offset);
			offset += 4;
			const rdlen = dv.getUint16(offset);
			offset += 2;
			const rdata = buf.slice(offset, offset + rdlen);
			offset += rdlen;
			let data;
			if (type === 1 && rdlen === 4) {
				data = `${rdata[0]}.${rdata[1]}.${rdata[2]}.${rdata[3]}`;
			} else if (type === 28 && rdlen === 16) {
				const segs = [];
				for (let j = 0; j < 16; j += 2) segs.push(((rdata[j] << 8) | rdata[j + 1]).toString(16));
				data = segs.join(":");
			} else {
				data = Array.from(rdata)
					.map((b) => b.toString(16).padStart(2, "0"))
					.join("");
			}
			answers.push({ name, type, TTL: ttl, data });
		}
		if (DNS_CACHE.size >= DNS_CACHE_MAX_ENTRIES) {
			const oldestKey = DNS_CACHE.keys().next().value;
			if (oldestKey !== undefined) DNS_CACHE.delete(oldestKey);
		}
		DNS_CACHE.set(cacheKey, { data: answers, expires: Date.now() + DNS_CACHE_TTL });
		return answers;
	} catch (e) {
		if (dohTimer) clearTimeout(dohTimer);
		cacheNegative();
		return [];
	}
}
function createUpstreamQueue({ getWriter, releaseWriter, retryConnect, closeConnection, name = "UpstreamQueue" }) {
	let chunks = [];
	let head = 0;
	let queuedBytes = 0;
	let draining = false;
	let closed = false;
	let bundleBuffer = null;
	let idleResolvers = [];
	let activeCompletions = null;
	const settleCompletions = (completions, err = null) => {
		if (!completions) return;
		for (const comp of completions) {
			if (comp) {
				if (err) comp.reject(err);
				else comp.resolve();
			}
		}
	};
	const rejectQueued = (err) => {
		for (let i = head; i < chunks.length; i++) {
			const item = chunks[i];
			if (item && item.completions) settleCompletions(item.completions, err);
		}
	};
	const compact = () => {
		if (head > 32 && head * 2 >= chunks.length) {
			chunks = chunks.slice(head);
			head = 0;
		}
	};
	const resolveIdle = () => {
		if (queuedBytes || draining || !idleResolvers.length) return;
		const resolvers = idleResolvers;
		idleResolvers = [];
		for (const resolve of resolvers) resolve();
	};
	const clear = (err = null) => {
		const closeErr = err || (closed ? new Error(`${name}: queue closed`) : null);
		if (closeErr) {
			rejectQueued(closeErr);
			settleCompletions(activeCompletions, closeErr);
			activeCompletions = null;
		}
		chunks = [];
		head = 0;
		queuedBytes = 0;
		resolveIdle();
	};
	const shift = () => {
		if (head >= chunks.length) return null;
		const item = chunks[head];
		chunks[head++] = undefined;
		queuedBytes -= item.chunk.byteLength;
		compact();
		return item;
	};
	const bundle = () => {
		const first = shift();
		if (!first) return null;
		if (head >= chunks.length || first.chunk.byteLength >= UPSTREAM_BUNDLE_TARGET_BYTES) return first;
		let byteLength = first.chunk.byteLength;
		let end = head;
		let allowRetry = first.allowRetry;
		let completions = first.completions || null;
		while (end < chunks.length) {
			const next = chunks[end];
			const nextLength = byteLength + next.chunk.byteLength;
			if (nextLength > UPSTREAM_BUNDLE_TARGET_BYTES) break;
			byteLength = nextLength;
			allowRetry = allowRetry && next.allowRetry;
			if (next.completions) completions = completions ? completions.concat(next.completions) : next.completions;
			end++;
		}
		if (end === head) return first;
		const output = (bundleBuffer ||= new Uint8Array(UPSTREAM_BUNDLE_TARGET_BYTES));
		output.set(first.chunk);
		let offset = first.chunk.byteLength;
		while (head < end) {
			const next = chunks[head];
			chunks[head++] = undefined;
			queuedBytes -= next.chunk.byteLength;
			output.set(next.chunk, offset);
			offset += next.chunk.byteLength;
		}
		compact();
		return { chunk: output.subarray(0, byteLength), allowRetry, completions };
	};
	const drain = async () => {
		if (draining || closed) return;
		draining = true;
		try {
			let batchCount = 0;
			for (;;) {
				if (closed) break;
				const item = bundle();
				if (!item) break;
				let writer = getWriter();
				if (!writer) throw new Error(`${name}: remote writer unavailable`);
				const completions = item.completions || null;
				activeCompletions = completions;
				try {
					try {
						await writer.write(item.chunk);
					} catch (err) {
						releaseWriter?.();
						if (!item.allowRetry || typeof retryConnect !== "function") throw err;
						await retryConnect();
						writer = getWriter();
						if (!writer) throw err;
						await writer.write(item.chunk);
					}
					settleCompletions(completions);
				} catch (err) {
					settleCompletions(completions, err);
					throw err;
				} finally {
					if (activeCompletions === completions) activeCompletions = null;
				}
				batchCount++;
				if (batchCount >= 16) {
					await Promise.resolve();
					batchCount = 0;
				}
			}
		} catch (err) {
			closed = true;
			clear(err);
			try {
				closeConnection?.(err);
			} catch (_) {}
		} finally {
			draining = false;
			if (!closed && head < chunks.length) queueMicrotask(drain);
			else resolveIdle();
		}
	};
	const enqueue = (data, allowRetry = true, waitForFlush = false) => {
		if (closed) return false;
		if (!getWriter()) return false;
		const chunk = convertToUint8Array(data);
		if (!chunk.byteLength) return true;
		const nextBytes = queuedBytes + chunk.byteLength;
		const nextItems = chunks.length - head + 1;
		if (nextBytes > UPSTREAM_QUEUE_MAX_BYTES || nextItems > UPSTREAM_QUEUE_MAX_ITEMS) {
			closed = true;
			const err = Object.assign(new Error(`${name}: upload queue overflow (${nextBytes}B/${nextItems})`), { isQueueOverflow: true });
			clear(err);
			try {
				closeConnection?.(err);
			} catch (_) {}
			throw err;
		}
		let completionPromise = null;
		let completions = null;
		if (waitForFlush) {
			completions = [];
			completionPromise = new Promise((resolve, reject) => completions.push({ resolve, reject }));
		}
		chunks.push({ chunk, allowRetry, completions });
		queuedBytes = nextBytes;
		if (!draining) queueMicrotask(drain);
		return waitForFlush ? completionPromise.then(() => true) : true;
	};
	return {
		writeAndAwait(data, allowRetry = true) {
			return enqueue(data, allowRetry, true);
		},
		// نسخه‌ی غیربلاکه: مثل writeAndAwait تیکه رو صف می‌کنه ولی منتظر تموم‌شدن نوشتن واقعی روی سوکت نمی‌مونه،
		// پس آپلود سریع باقی می‌مونه. وقتی صف به ~۷۰٪ سقفش نزدیک می‌شه، به‌جای این‌که بذاریم پر بشه و کل
		// کانکشن با خطای overflow قطع بشه، یه فشار برگشتی نرم اعمال می‌کنیم: کمی صبر می‌کنیم تا خالی‌تر بشه.
		async write(data, allowRetry = true) {
			const result = enqueue(data, allowRetry, false);
			if (result === false || result === true) {
				if (queuedBytes > UPSTREAM_QUEUE_MAX_BYTES * 0.7) {
					const softLimit = UPSTREAM_QUEUE_MAX_BYTES * 0.5;
					while (!closed && queuedBytes > softLimit) {
						await new Promise((r) => setTimeout(r, 15));
					}
				}
				return result;
			}
			return result;
		},
		async awaitEmpty() {
			if (!queuedBytes && !draining) return;
			await new Promise((resolve) => idleResolvers.push(resolve));
		},
		clear() {
			closed = true;
			clear();
		},
	};
}
function createDownstreamSender(webSocket, headerData = null) {
	const MAX_CAP = 256 * 1024;
	const MIN_CAP = 16 * 1024;
	let currentPacketCap = 128 * 1024;
	const tailBytes = 512;
	let header = headerData;
	let pendingBuffer = null;
	let pendingBytes = 0;
	let flushPromise = null;
	let microtaskQueued = false;
	const adjustSmartBuffer = () => {
		const buffered = webSocket.bufferedAmount || 0;
		if (buffered > 256 * 1024) {
			currentPacketCap = Math.max(MIN_CAP, Math.floor(currentPacketCap / 2));
		} else if (buffered < 32 * 1024) {
			currentPacketCap = Math.min(MAX_CAP, currentPacketCap * 2);
		}
	};
	const sendRawChunk = async (chunk) => {
		if (webSocket.readyState !== 1) throw new Error("ws.readyState is not open");
		webSocket.send(chunk);
		// فشار برگشتی واقعی: تا وقتی بافر وب‌سوکت خالی نشده، خوندن از سوکت مقصد (و در نتیجه ویدیو) متوقف می‌شه
		if (typeof webSocket.bufferedAmount === "number" && webSocket.bufferedAmount > 1024 * 1024) {
			await waitForBackpressure(webSocket);
		}
	};
	const attachResponseHeader = (chunk) => {
		if (!header) return chunk;
		const merged = new Uint8Array(header.length + chunk.byteLength);
		merged.set(header, 0);
		merged.set(chunk, header.length);
		header = null;
		return merged;
	};
	const flush = async () => {
		microtaskQueued = false;
		while (flushPromise) await flushPromise;
		if (!pendingBytes) return;
		const output = pendingBuffer.slice(0, pendingBytes);
		adjustSmartBuffer();
		pendingBytes = 0;
		flushPromise = sendRawChunk(output).finally(() => {
			flushPromise = null;
		});
		return flushPromise;
	};
	return {
		async sendDirect(data) {
			let chunk = convertToUint8Array(data);
			if (!chunk.byteLength) return;
			chunk = attachResponseHeader(chunk);
			await sendRawChunk(chunk);
		},
		async send(data) {
			let chunk = convertToUint8Array(data);
			if (!chunk.byteLength) return;
			chunk = attachResponseHeader(chunk);
			let offset = 0;
			const totalBytes = chunk.byteLength;
			while (offset < totalBytes) {
				if (!pendingBytes && totalBytes - offset >= currentPacketCap) {
					const sendBytes = Math.min(currentPacketCap, totalBytes - offset);
					const view = offset || sendBytes !== totalBytes ? chunk.subarray(offset, offset + sendBytes) : chunk;
					await sendRawChunk(view);
					offset += sendBytes;
					adjustSmartBuffer();
					continue;
				}
				const copyBytes = Math.min(currentPacketCap - pendingBytes, totalBytes - offset);
				if (!pendingBuffer) pendingBuffer = new Uint8Array(MAX_CAP);
				pendingBuffer.set(chunk.subarray(offset, offset + copyBytes), pendingBytes);
				pendingBytes += copyBytes;
				offset += copyBytes;
				if (pendingBytes >= currentPacketCap || currentPacketCap - pendingBytes < tailBytes) {
					await flush();
				} else if (!microtaskQueued) {
					microtaskQueued = true;
					queueMicrotask(() => {
						if (pendingBytes) flush().catch(() => closeSocketQuietly(webSocket));
					});
				}
			}
		},
		flush,
	};
}
async function waitForBackpressure(ws) {
	if (typeof ws.bufferedAmount === "number") {
		// قبلاً فقط از لحظه‌ی ورود به این تابع ۶۰ ثانیه می‌شمرد و اگه توی کل این ۶۰ ثانیه بافر بالای ۱MB
		// مونده بود (که توی یه دانلود سنگین و پرسرعت کاملاً عادیه - بافر مدام پر و خالی می‌شه و ممکنه
		// همیشه بالای ۱MB بمونه چون داده به همون سرعت که خالی می‌شه دوباره پر می‌شه) سوکت رو "مرده" فرض
		// می‌کرد و می‌بست. همین باعث می‌شد وسط یه دانلود کاملاً سالم، دقیقاً حدود ۱ دقیقه بعد قطع بشه.
		// حالا فقط وقتی می‌بندیم که بافر واقعاً گیر کرده باشه: یعنی ۶۰ ثانیه پشت‌سرهم هیچ کاهشی توی
		// bufferedAmount نبینیم (پس واقعاً هیچی به سمت کلاینت نرفته و اتصال مرده‌ست)، نه صرفاً بالای ۱MB بودنش.
		let lastAmount = ws.bufferedAmount;
		let lastProgress = Date.now();
		while (ws.bufferedAmount > 1024 * 1024) {
			if (ws.readyState !== WebSocket.OPEN) break;
			if (ws.bufferedAmount < lastAmount) lastProgress = Date.now();
			lastAmount = ws.bufferedAmount;
			if (Date.now() - lastProgress > 60000) {
				closeSocketQuietly(ws);
				break;
			}
			await new Promise((r) => setTimeout(r, 5));
		}
	}
}
async function connectStreams(remoteSocket, webSocket, headerData, retryFunc, onBytes) {
	let header = headerData,
		hasData = false;
	const downstreamSender = createDownstreamSender(webSocket, header);
	header = null;
	try {
		let reader = remoteSocket.readable.getReader({ mode: "byob" });
		let useBYOB = true;
		reader.releaseLock();
		if (useBYOB) {
			// بافر واسط: تا وقتی ارسال به کلاینت مشغوله، خوندن از سوکت مقصد کاملاً متوقف نشه (قبلاً فقط ۱ تکه جا داشت
			// و هر توقف کوتاه، خوندن رو هم قطع می‌کرد و جریان ویدیو حالت stop-and-go پیدا می‌کرد)
			const transformStream = new TransformStream({
				async transform(chunk, controller) {
					hasData = true;
					if (typeof onBytes === "function") onBytes(chunk.byteLength);
					controller.enqueue(chunk);
				}
			}, new ByteLengthQueuingStrategy({ highWaterMark: 128 * 1024 }), new ByteLengthQueuingStrategy({ highWaterMark: 128 * 1024 }));
			const writePromise = transformStream.readable.pipeTo(new WritableStream({
				async write(chunk) {
					await downstreamSender.send(chunk);
				}
			}));
			await remoteSocket.readable.pipeTo(transformStream.writable);
			await writePromise;
		}
	} catch (e) {
		let reader = null;
		try { reader = remoteSocket.readable.getReader(); } catch (_) { reader = null; }
		if (reader) try {
			while (true) {
				if (webSocket.bufferedAmount > 1024 * 1024) await waitForBackpressure(webSocket);
				const { done, value } = await reader.read();
				if (done) break;
				if (!value || value.byteLength === 0) continue;
				hasData = true;
				if (typeof onBytes === "function") onBytes(value.byteLength);
				await downstreamSender.send(value);
			}
		} finally {
			try { reader.cancel(); } catch (err) {}
			try { reader.releaseLock(); } catch (err) {}
		}
	} finally {
		await downstreamSender.flush();
		closeSocketQuietly(webSocket);
	}
	if (!hasData && retryFunc) await retryFunc();
}
// یه هاست IPv6 خامه یا نه (دامنه/IPv4 => false، آدرس IPv6 با یا بدون [] => true)
function isIPv6Literal(host) {
	if (typeof host !== "string" || !host) return false;
	const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
	return bare.includes(":");
}
// باگ workerd: connect() داخلش hostname و port رو با ":" بهم می‌چسبونه (hostname:port)؛ برای IPv6 باید
// hostname توی [] باشه وگرنه چندتا ":" با ":" جداکننده‌ی پورت قاطی می‌شه و اتصال fail می‌کنه.
// (رفرنس: PR شماره‌ی ۵۰۶ ریپوی byJoey/cfnew و ۴۳۷ ریپوی yonggekkk/Cloudflare-vless-trojan)
function bracketizeHost(host) {
	if (isIPv6Literal(host) && !host.startsWith("[")) return `[${host}]`;
	return host;
}
async function connectDirect(address, port, initialData = null, targetDoh = "https://cloudflare-dns.com/dns-query") {
	const socket = connect({ hostname: bracketizeHost(address), port: port });
	let openTimer = null;
	try {
		await Promise.race([socket.opened, new Promise((_, reject) => { openTimer = setTimeout(() => reject(new Error("timeout")), 5000); })]);
	} catch (e) {
		// سوکتِ نیمه‌باز رو ببند (قبلاً نشت می‌کرد) و مشخص کن خطا مربوط به مرحله‌ی اتصاله، نه ارسال دیتا
		try { socket.close(); } catch (_) {}
		const connErr = e instanceof Error ? e : new Error(String(e));
		connErr.connectPhase = true;
		throw connErr;
	} finally {
		if (openTimer) clearTimeout(openTimer);
	}
	if (initialData && initialData.byteLength > 0) {
		const w = socket.writable.getWriter();
		await w.write(convertToUint8Array(initialData));
		w.releaseLock();
	}
	return socket;
}
async function forwardvIeesUDP(udpChunk, webSocket, respHeader, onBytes, dnsServer = "8.8.4.4") {
	const requestData = convertToUint8Array(udpChunk);
	// هر پیام UDP توی VLESS با پیشوند ۲بایتی طول میاد (دقیقاً فرمت DNS-over-TCP). تعداد کوئری‌های داخل این تکه رو
	// می‌شماریم تا بدونیم دقیقاً چند تا پاسخ باید برگرده و بعد از دریافت همون‌ها سوکت رو ببندیم.
	let expected = 0;
	for (let o = 0; o + 2 <= requestData.byteLength; ) {
		const l = (requestData[o] << 8) | requestData[o + 1];
		expected++;
		o += 2 + l;
	}
	if (expected < 1) expected = 1;
	let tcpSocket = null;
	let reader = null;
	let timeoutId = null;
	try {
		tcpSocket = connect({ hostname: bracketizeHost(dnsServer), port: 53 });
		// قبلاً تا بسته‌شدن سوکت از سمت سرور DNS (یا ۱۰ ثانیه تایم‌اوت) صبر می‌کرد؛ چون پیام‌های هر وب‌سوکت پشت‌سرهم
		// پردازش می‌شن، یه DNS کند باعث می‌شد همه‌ی کوئری‌های بعدی (و در نتیجه باز شدن اتصال‌های جدید یوتیوب) گیر کنن.
		timeoutId = setTimeout(() => {
			try { tcpSocket.close(); } catch (e) {}
		}, 4000);
		const writer = tcpSocket.writable.getWriter();
		await writer.write(requestData);
		writer.releaseLock();
		reader = tcpSocket.readable.getReader();
		let vIeesHeader = respHeader;
		let buf = new Uint8Array(0);
		let got = 0;
		while (got < expected) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || !value.byteLength) continue;
			buf = buf.byteLength ? concatBytes(buf, value) : value;
			// فریم‌های کامل (۲ بایت طول + بدنه) رو جدا و ارسال می‌کنیم
			let off = 0;
			while (buf.byteLength - off >= 2) {
				const l = (buf[off] << 8) | buf[off + 1];
				if (buf.byteLength - off < 2 + l) break;
				const frame = buf.subarray(off, off + 2 + l);
				off += 2 + l;
				got++;
				if (typeof onBytes === "function") onBytes(frame.byteLength);
				if (webSocket.readyState !== WebSocket.OPEN) return;
				if (vIeesHeader) {
					const merged = new Uint8Array(vIeesHeader.length + frame.byteLength);
					merged.set(vIeesHeader, 0);
					merged.set(frame, vIeesHeader.length);
					webSocket.send(merged.buffer);
					vIeesHeader = null;
				} else {
					webSocket.send(frame);
				}
			}
			if (off > 0) buf = buf.slice(off);
		}
	} catch (e) {
	} finally {
		if (timeoutId) clearTimeout(timeoutId);
		try { if (reader) reader.releaseLock(); } catch (e) {}
		try { if (tcpSocket) tcpSocket.close(); } catch (e) {}
	}
}
function extractUUIDFromvIees(data) {
	if (data.byteLength < 17) return null;
	const hex = [...data.slice(1, 17)].map((b) => b.toString(16).padStart(2, "0")).join("");
	return `${hex.substring(0, 8)}-${hex.substring(8, 12)}-${hex.substring(12, 16)}-${hex.substring(16, 20)}-${hex.substring(20)}`;
}
function trackRequest(env, ctx) {
	GLOBAL_REQ_COUNT++;
	const now = Date.now();
	if ((now - GLOBAL_LAST_REQ_WRITE > 900000 || GLOBAL_REQ_COUNT > 5000) && GLOBAL_REQ_COUNT > 0) {
		GLOBAL_LAST_REQ_WRITE = now;
		const countToSave = GLOBAL_REQ_COUNT;
		GLOBAL_REQ_COUNT = 0;
		const task = async () => {
			try {
				const today = new Date().toISOString().split("T")[0];
				await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('req_total', ?) ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + ?").bind(String(countToSave), String(countToSave)).run();
				const lastDateRow = await env.DB.prepare("SELECT value FROM settings WHERE key = 'req_last_date'").first();
				if (!lastDateRow || lastDateRow.value !== today) {
					await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('req_last_date', ?) ON CONFLICT(key) DO UPDATE SET value = ?").bind(today, today).run();
					await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('req_today', ?) ON CONFLICT(key) DO UPDATE SET value = ?").bind(String(countToSave), String(countToSave)).run();
				} else {
					await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('req_today', ?) ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + ?").bind(String(countToSave), String(countToSave)).run();
				}
			} catch (e) {}
		};
		if (ctx) ctx.waitUntil(task());
		else task();
	}
}
/*
[1.
*/
async function connectProxy(proxyStr, destAddr, destPort, initialData) {
	let normalized = proxyStr;
	if (proxyStr.includes("t.me/socks") || proxyStr.includes("tg://socks")) {
		const server = proxyStr.match(/server=([^&]+)/)?.[1];
		const port = proxyStr.match(/port=([^&]+)/)?.[1];
		const user = proxyStr.match(/user=([^&]+)/)?.[1];
		const pass = proxyStr.match(/pass=([^&]+)/)?.[1];
		if (server && port) {
			normalized = user && pass ? `socks5://${user}:${pass}@${server}:${port}` : `socks5://${server}:${port}`;
		}
	}
	const isHttp = normalized.toLowerCase().startsWith("http://") || normalized.toLowerCase().startsWith("https://");
	const isSocks4 = normalized.toLowerCase().startsWith("socks4://");
	let cleanStr = normalized.replace(/^(socks4|socks5|socks|http|https):\/\//i, "");
	if (isHttp) {
		return await connectHttp(cleanStr, destAddr, destPort, initialData);
	}
	if (isSocks4) {
		return await connectSocks4(cleanStr, destAddr, destPort, initialData);
	}
	return await connectSocks5(cleanStr, destAddr, destPort, initialData);
}
async function connectSocks4(proxyStr, destAddr, destPort, initialData) {
	const { user, pass, host, port, auth } = parseProxyConfig(proxyStr, 1080);
	const socket = connect({ hostname: bracketizeHost(host), port: port });
	const reader = socket.readable.getReader();
	const writer = socket.writable.getWriter();
	try {
		const portHigh = (destPort >> 8) & 0xff;
		const portLow = destPort & 0xff;
		let req;
		if (isIPv4(destAddr)) {
			const ipBytes = destAddr.split(".").map(Number);
			req = new Uint8Array([0x04, 0x01, portHigh, portLow, ipBytes[0], ipBytes[1], ipBytes[2], ipBytes[3], 0x00]);
		} else {
			const hostBytes = new TextEncoder().encode(destAddr);
			req = new Uint8Array(9 + hostBytes.length + 1);
			req[0] = 0x04;
			req[1] = 0x01;
			req[2] = portHigh;
			req[3] = portLow;
			req[4] = 0x00;
			req[5] = 0x00;
			req[6] = 0x00;
			req[7] = 0x01;
			req[8] = 0x00;
			req.set(hostBytes, 9);
			req[9 + hostBytes.length] = 0x00;
		}
		await writer.write(req);
		let res = await reader.read();
		if (res.done || !res.value || res.value[0] !== 0x00 || res.value[1] !== 0x5a) {
			throw new Error("پـروکـسـی SOCKS4 وصل نشد یا اتصال را رد کرد");
		}
		if (initialData && initialData.byteLength > 0) {
			await writer.write(convertToUint8Array(initialData));
		}
		writer.releaseLock();
		reader.releaseLock();
		return socket;
	} catch (e) {
		try {
			writer.releaseLock();
		} catch (err) {}
		try {
			reader.releaseLock();
		} catch (err) {}
		try {
			socket.close();
		} catch (err) {}
		throw e;
	}
}
function parseProxyConfig(proxyStr, defaultPort) {
	let user = "",
		pass = "",
		host = "",
		port = defaultPort;
	let auth = false,
		remain = proxyStr;
	if (remain.includes("@")) {
		const atIdx = remain.lastIndexOf("@");
		const authPart = remain.substring(0, atIdx);
		remain = remain.substring(atIdx + 1);
		const colonIdx = authPart.indexOf(":");
		if (colonIdx !== -1) {
			user = authPart.substring(0, colonIdx);
			pass = authPart.substring(colonIdx + 1);
		} else {
			user = authPart;
		}
		auth = true;
	}
	if (remain.startsWith("[")) {
		const closeIdx = remain.indexOf("]");
		if (closeIdx !== -1) {
			host = remain.substring(1, closeIdx);
			if (remain.length > closeIdx + 1 && remain[closeIdx + 1] === ":") port = parseInt(remain.substring(closeIdx + 2)) || defaultPort;
		}
	} else {
		const lastColon = remain.lastIndexOf(":");
		if (lastColon !== -1 && remain.indexOf(":") === lastColon) {
			host = remain.substring(0, lastColon);
			port = parseInt(remain.substring(lastColon + 1)) || defaultPort;
		} else {
			host = remain;
		}
	}
	return { user, pass, host, port, auth };
}
async function connectSocks5(socksStr, destAddr, destPort, initialData) {
	const { user, pass, host, port, auth } = parseProxyConfig(socksStr, 1080);
	const socket = connect({ hostname: bracketizeHost(host), port: port });
	const reader = socket.readable.getReader();
	const writer = socket.writable.getWriter();
	const readWithTimeout = (r, ms) => Promise.race([
		r.read(),
		new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), ms))
	]);
	try {
		if (auth) {
			await writer.write(new Uint8Array([0x05, 0x02, 0x00, 0x02]));
		} else {
			await writer.write(new Uint8Array([0x05, 0x01, 0x00]));
		}
		let res = await readWithTimeout(reader, 4000);
		if (res.done || !res.value || res.value[0] !== 0x05) throw new Error("پاسخ نامعتبر از سرور (پـروکـسـی SOCKS5 نیست یا خاموش است)");
		const method = res.value[1];
		if (method === 0x02) {
			const uEnc = new TextEncoder().encode(user);
			const pEnc = new TextEncoder().encode(pass);
			const authReq = new Uint8Array(1 + 1 + uEnc.length + 1 + pEnc.length);
			authReq[0] = 0x01;
			authReq[1] = uEnc.length;
			authReq.set(uEnc, 2);
			authReq[2 + uEnc.length] = pEnc.length;
			authReq.set(pEnc, 3 + uEnc.length);
			await writer.write(authReq);
			let authRes = await readWithTimeout(reader, 4000);
			if (authRes.done || !authRes.value || authRes.value[1] !== 0x00) throw new Error("نام کاربری یا رمز عبور پـروکـسـی اشتباه است");
		}
		let addrType = 0x03;
		let addrBytes;
		if (isIPv4(destAddr)) {
			addrType = 0x01;
			addrBytes = new Uint8Array(destAddr.split(".").map(Number));
		} else if (destAddr.includes(":")) {
			addrType = 0x04;
			addrBytes = new Uint8Array(16);
			const blocks = destAddr.split(":");
			for (let i = 0; i < 8; i++) {
				const val = parseInt(blocks[i] || "0", 16);
				addrBytes[i * 2] = (val >> 8) & 0xff;
				addrBytes[i * 2 + 1] = val & 0xff;
			}
		} else {
			const enc = new TextEncoder().encode(destAddr);
			addrBytes = new Uint8Array(1 + enc.length);
			addrBytes[0] = enc.length;
			addrBytes.set(enc, 1);
		}
		const req = new Uint8Array(4 + addrBytes.length + 2);
		req[0] = 0x05;
		req[1] = 0x01;
		req[2] = 0x00;
		req[3] = addrType;
		req.set(addrBytes, 4);
		const portOffset = 4 + addrBytes.length;
		req[portOffset] = (destPort >> 8) & 0xff;
		req[portOffset + 1] = destPort & 0xff;
		await writer.write(req);
		let connRes = await readWithTimeout(reader, 4000);
		if (connRes.done || !connRes.value || connRes.value[1] !== 0x00) throw new Error("پـروکـسـی وصل شد اما دسترسی به اینترنت آزاد ندارد");
		if (initialData && initialData.byteLength > 0) {
			await writer.write(convertToUint8Array(initialData));
		}
		writer.releaseLock();
		reader.releaseLock();
		return socket;
	} catch (e) {
		try {
			writer.releaseLock();
		} catch (err) {}
		try {
			reader.releaseLock();
		} catch (err) {}
		try {
			socket.close();
		} catch (err) {}
		throw e;
	}
}
async function connectHttp(proxyStr, destAddr, destPort, initialData) {
	const { user, pass, host, port, auth } = parseProxyConfig(proxyStr, 80);
	const socket = connect({ hostname: bracketizeHost(host), port: port });
	const reader = socket.readable.getReader();
	const writer = socket.writable.getWriter();
	try {
		const safeDest = destAddr.includes(":") ? `[${destAddr}]` : destAddr;
		let req = `CONNECT ${safeDest}:${destPort} HTTP/1.1\r\nHost: ${safeDest}:${destPort}\r\n`;
		if (auth) {
			const authBase64 = btoa(`${user}:${pass}`);
			req += `Proxy-Authorization: Basic ${authBase64}\r\n`;
		}
		req += "\r\n";
		await writer.write(new TextEncoder().encode(req));
		let resStr = "";
		const dec = new TextDecoder();
		while (true) {
			const res = await reader.read();
			if (res.done || !res.value) throw new Error("proxy_closed");
			resStr += dec.decode(res.value, { stream: true });
			if (resStr.includes("\r\n\r\n")) {
				const match = resStr.match(/^HTTP\/\d\.\d\s+(\d+)/);
				if (match && match[1] === "200") {
					break;
				} else {
					throw new Error("proxy_error_" + (match ? match[1] : "unknown"));
				}
			}
		}
		if (initialData && initialData.byteLength > 0) {
			await writer.write(convertToUint8Array(initialData));
		}
		writer.releaseLock();
		reader.releaseLock();
		return socket;
	} catch (e) {
		try {
			writer.releaseLock();
		} catch (err) {}
		try {
			reader.releaseLock();
		} catch (err) {}
		try {
			socket.close();
		} catch (err) {}
		throw e;
	}
}
const ALIS_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512">
  <defs>
    <radialGradient id="alisBg" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#0e2348"/>
      <stop offset="100%" stop-color="#020617"/>
    </radialGradient>
    <filter id="alisGlow" x="-20%" y="-20%" width="140%" height="140%">
      <feDropShadow dx="0" dy="0" stdDeviation="16" flood-color="#3b82f6" flood-opacity="0.6"/>
    </filter>
  </defs>
  <rect width="512" height="512" rx="128" fill="#000000"/>
  <rect x="48" y="48" width="416" height="416" rx="96" fill="url(#alisBg)" stroke="#3b82f6" stroke-width="16" filter="url(#alisGlow)"/>
  <rect x="56" y="56" width="400" height="400" rx="88" fill="none" stroke="#60a5fa" stroke-width="4" stroke-opacity="0.4"/>
  <g transform="translate(128, 128) scale(10.666)" filter="url(#alisGlow)">
    <path d="M13 10V3L4 14h7v7l9-11h-7z" fill="#38bdf8" fill-opacity="0.3" stroke="#60a5fa" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
  </g>
</svg>`;
const PWA_MANIFEST = JSON.stringify({
	name: "Alis Panel",
	short_name: "Alis Panel",
	description: "پنل مدیریت پیشرفته کانفیگ و کاربران آلیس",
	start_url: "/panel",
	scope: "/",
	display: "standalone",
	background_color: "#000000",
	theme_color: "#000000",
	dir: "rtl",
	lang: "fa-IR",
	orientation: "any",
	icons: [
		{ src: "/icon.svg", sizes: "192x192 512x512", type: "image/svg+xml", purpose: "any maskable" }
	],
	categories: ["utilities", "productivity"]
});
const PWA_SERVICE_WORKER = `
const CACHE_NAME = "alis-pwa-cache-v1";
const STATIC_ASSETS = [
	"https://cdn.tailwindcss.com",
	"https://cdn.jsdelivr.net/npm/sortablejs@1.15.2/Sortable.min.js",
	"https://cdn.jsdelivr.net/npm/qr-code-styling@1.5.0/lib/qr-code-styling.js"
];
self.addEventListener("install", (e) => {
	self.skipWaiting();
	e.waitUntil(
		caches.open(CACHE_NAME).then((cache) => {
			return cache.addAll(STATIC_ASSETS).catch(() => {});
		})
	);
});
self.addEventListener("activate", (e) => {
	e.waitUntil(
		caches.keys().then((keys) => {
			return Promise.all(
				keys.map((k) => {
					if (k !== CACHE_NAME) return caches.delete(k);
				})
			);
		}).then(() => self.clients.claim())
	);
});
self.addEventListener("fetch", (e) => {
	const url = new URL(e.request.url);
	if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/sub/") || url.pathname.startsWith("/feed/") || url.pathname.startsWith("/singbox/") || url.pathname.startsWith("/status/") || url.pathname.startsWith("/stream/")) {
		return;
	}
	if (STATIC_ASSETS.includes(e.request.url)) {
		e.respondWith(
			caches.match(e.request).then((cached) => cached || fetch(e.request).then((res) => {
				const clone = res.clone();
				caches.open(CACHE_NAME).then((cache) => cache.put(e.request, clone));
				return res;
			}))
		);
	}
});
`;
const COMMON_HEAD = `
	<script>
		if (localStorage.getItem('gfx-enabled') === 'false') {
			document.documentElement.classList.add('gfx-off');
		}
		if (localStorage.getItem('color-theme') === 'light') {
			document.documentElement.classList.remove('dark');
		} else {
			document.documentElement.classList.add('dark');
		}
		if (localStorage.getItem('grayscale-theme') === 'true') {
			document.documentElement.classList.add('grayscale-active');
		}
		/* پاک‌سازی کش قدیمی پرچم‌ها (نسخه قبلی emoji متنی که در ویندوز خراب بود) */
		try { localStorage.removeItem('proxy_flag_cache'); } catch(e) {}
	</script>
<script src="https://cdn.tailwindcss.com"></script>
<script src="https://cdn.jsdelivr.net/npm/sortablejs@1.15.2/Sortable.min.js"></script>
<script src="https://cdn.jsdelivr.net/npm/qr-code-styling@1.5.0/lib/qr-code-styling.js"></script>
	<link href="https://cdn.jsdelivr.net/gh/rastikerdar/vazirmatn@v33.003/Vazirmatn-font-face.css" rel="stylesheet" type="text/css" />
	<link rel="stylesheet" href="https://cdn.jsdelivr.net/gh/lipis/flag-icons@7.3.2/css/flag-icons.min.css">
<script>
	tailwind.config = {
		darkMode: 'class',
		theme: {
			extend: {
				fontFamily: { sans: ['Vazirmatn', 'sans-serif'] },
				colors: { amoled: { bg: '#000105', card: '#040914', input: '#081224', border: '#102040' } }
			}
		}
	}
</script>
<style>
	.cursor-wrapper {
		pointer-events: none;
		position: fixed;
		top: 0;
		left: 0;
		z-index: 9999;
		display: none;
	}
	@media (pointer: fine) {
		html:not(.gfx-off) * {
			cursor: none !important;
		}
		html:not(.gfx-off) .cursor-wrapper {
			display: block;
		}
	}
	#cursor-dot {
		width: 6px;
		height: 6px;
		background-color: #2563eb;
		border-radius: 50%;
		box-shadow: 0 0 8px #2563eb, 0 0 16px #1d4ed8;
		transform: translate(-50%, -50%);
	}
	#cursor-ring-pos {
		width: 36px;
		height: 36px;
		transform: translate(-50%, -50%);
		transition: width 0.2s cubic-bezier(0.16, 1, 0.3, 1), height 0.2s cubic-bezier(0.16, 1, 0.3, 1);
	}
	#cursor-ring-visual {
		width: 100%;
		height: 100%;
		border: 1.5px dashed rgba(37, 99, 235, 0.9);
		border-radius: 50%;
		animation: spinRing 10s linear infinite;
		transition: border-color 0.2s, background-color 0.2s;
	}
	@keyframes spinRing {
		from { transform: rotate(0deg); }
		to { transform: rotate(360deg); }
	}
	body.hover-active #cursor-ring-pos {
		width: 48px;
		height: 48px;
	}
	body.hover-active #cursor-ring-visual {
		border: 2px solid #2563eb;
		background-color: rgba(37, 99, 235, 0.2);
		animation: spinRingFast 3s linear infinite;
	}
	@keyframes spinRingFast {
		from { transform: rotate(0deg); }
		to { transform: rotate(360deg); }
	}
	#cursor-glow-pos {
		width: 40px;
		height: 40px;
		transform: translate(-50%, -50%);
		transition: width 0.2s cubic-bezier(0.16, 1, 0.3, 1), height 0.2s cubic-bezier(0.16, 1, 0.3, 1);
	}
	body.hover-active #cursor-glow-pos {
		width: 54px;
		height: 54px;
	}
	#cursor-glow-visual {
		width: 100%;
		height: 100%;
		border-radius: 50%;
		background: radial-gradient(circle, rgba(37, 99, 235, 0.4) 0%, rgba(29, 78, 216, 0.1) 40%, transparent 70%);
	}
		:root {
			--bg-tint: rgba(59, 130, 246, 0.03);
			--plane-color: #93c5fd; 
			--plane-dark: #f9fafb;
			--plane-opacity: 0.20;
		}
		.dark {
			--bg-tint: rgba(16, 32, 64, 0.4); 
			--plane-color: #1d4ed8; 
			--plane-dark: #000105;
			--plane-opacity: 0.15;
		}
		.bg-canvas { position: fixed; inset: 0; z-index: 0; pointer-events: none; }
		#waves { position: fixed; inset: 0; width: 100%; height: 100%; display: block; }
		.vignette {
			position: fixed; inset: 0; z-index: 2; pointer-events: none;
			background: radial-gradient(ellipse at center, transparent 35%, rgba(255,255,255,0.5) 100%);
		}
		.dark .vignette {
			background: radial-gradient(ellipse at center, transparent 35%, rgba(0,1,5,0.85) 100%);
		}
		.ambient {
			position: fixed; inset: 0; z-index: 1; pointer-events: none;
			background:
				radial-gradient(700px 500px at 12% 20%, var(--bg-tint), transparent 60%),
				radial-gradient(800px 600px at 90% 90%, var(--bg-tint), transparent 60%);
		}
</style>
<script>
	document.addEventListener('DOMContentLoaded', () => {
		if (window.matchMedia('(pointer: fine)').matches && localStorage.getItem('gfx-enabled') !== 'false') {
			const glowPos = document.createElement('div');
			glowPos.id = 'cursor-glow-pos';
			glowPos.className = 'cursor-wrapper';
			glowPos.innerHTML = '<div id="cursor-glow-visual"></div>';
			document.body.appendChild(glowPos);
			const ringPos = document.createElement('div');
			ringPos.id = 'cursor-ring-pos';
			ringPos.className = 'cursor-wrapper';
			ringPos.innerHTML = '<div id="cursor-ring-visual"></div>';
			document.body.appendChild(ringPos);
			const dot = document.createElement('div');
			dot.id = 'cursor-dot';
			dot.className = 'cursor-wrapper';
			document.body.appendChild(dot);
			let mouseX = window.innerWidth / 2;
			let mouseY = window.innerHeight / 2;
			let ringX = mouseX, ringY = mouseY;
			let glowX = mouseX, glowY = mouseY;
			let isMoving = false;
			window.addEventListener('mousemove', (e) => {
				mouseX = e.clientX;
				mouseY = e.clientY;
				dot.style.transform = 'translate3d(' + mouseX + 'px, ' + mouseY + 'px, 0) translate(-50%, -50%)';
				if (!isMoving) {
					isMoving = true;
					requestAnimationFrame(animatePhysics);
				}
			}, { passive: true });
			function animatePhysics() {
				ringX += (mouseX - ringX) * 0.45;
				ringY += (mouseY - ringY) * 0.45;
				ringPos.style.transform = 'translate3d(' + ringX + 'px, ' + ringY + 'px, 0) translate(-50%, -50%)';
				glowX += (mouseX - glowX) * 0.25;
				glowY += (mouseY - glowY) * 0.25;
				glowPos.style.transform = 'translate3d(' + glowX + 'px, ' + glowY + 'px, 0) translate(-50%, -50%)';
				if (Math.abs(mouseX - ringX) < 0.5 && Math.abs(mouseY - ringY) < 0.5) {
					isMoving = false;
				} else {
					requestAnimationFrame(animatePhysics);
				}
			}
			document.addEventListener('mouseover', (e) => {
				if (e.target.closest('a, button, input, select, label, [role="button"], textarea')) {
					document.body.classList.add('hover-active');
				}
			});
			document.addEventListener('mouseout', (e) => {
				if (e.target.closest('a, button, input, select, label, [role="button"], textarea')) {
					document.body.classList.remove('hover-active');
				}
			});
		}
	});
</script>`;
const COMMON_TOAST_HTML = `<div id="toast-container" class="fixed top-5 left-1/2 -translate-x-1/2 z-[9999] flex flex-col gap-2 pointer-events-none"></div>`;
const COMMON_WAVES_SCRIPT = `
	<canvas id="waves" class="bg-canvas"></canvas>
	<script src="https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js"></script>
	<script>
	  (function initWaves(){
		const canvas = document.getElementById('waves');
		if (!canvas) return;
		if (document.documentElement.classList.contains('gfx-off')) {
			canvas.style.display = 'none';
			return;
		}
		const IS_MOBILE = window.innerWidth < 768;
		const renderer = new THREE.WebGLRenderer({ canvas: canvas, antialias: false, alpha: false, powerPreference: "default" });
		renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1));
		renderer.setSize(window.innerWidth, window.innerHeight);
		
		const isDarkInit = document.documentElement.classList.contains('dark');
		renderer.setClearColor(isDarkInit ? 0x000105 : 0xf9fafb, 1);
		const scene = new THREE.Scene();
		const camera = new THREE.PerspectiveCamera(60, window.innerWidth/window.innerHeight, 0.1, 200);
		camera.position.set(0, 0, IS_MOBILE ? 35 : 14);
		const segX = IS_MOBILE ? 80 : 80;
		const segY = IS_MOBILE ? 40 : 40;
		const geom = new THREE.PlaneGeometry(80, IS_MOBILE ? 90 : 40, segX, segY);
		const vertShader = "uniform float uTime; uniform float uStrength; varying float vElev; void main(){ vec3 p = position; float x = p.x * 0.2 + uTime * 0.3; float y = p.y * 0.2 + uTime * 0.25; float wave = sin(x)*cos(y)*1.6 + sin(x*2.1 + uTime)*0.7 + cos(y*1.7 - uTime*0.6)*0.7; wave *= uStrength * 1.5; p.z += wave; vElev = wave; gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0); }";
		const fragShader = "varying float vElev; uniform vec3 uHigh; uniform vec3 uLow; uniform float uFade; void main(){ float t = clamp((vElev + 2.0) / 4.0, 0.0, 1.0); vec3 col = mix(uLow, uHigh, t); gl_FragColor = vec4(col, uFade); }";
		function makePlane(px, py, pz, rx, ry, rz, high, low, fade){
		  const mat = new THREE.ShaderMaterial({
			wireframe: true, 
			transparent: true, 
			depthWrite: false,
			uniforms:{
			  uTime:{value:0}, 
			  uStrength:{value:1.1},
			  uHigh:{value:new THREE.Color(high)}, 
			  uLow:{value:new THREE.Color(low)},
			  uFade:{value:fade}
			},
			vertexShader: vertShader, 
			fragmentShader: fragShader
		  });
		  const m = new THREE.Mesh(geom, mat);
		  m.position.set(px, py, pz);
		  m.rotation.set(rx, ry, rz);
		  return m;
		}
		const cs = getComputedStyle(document.documentElement);
		const yOffset = IS_MOBILE ? 14 : 8;
		
		const topPlane = makePlane(0, yOffset, -5, -Math.PI/2.4, 0, 0, '#1e40af', '#040914', 0.35);
		const midPlane = makePlane(
		  0, 0, -25, 0, 0, 0, 
		  cs.getPropertyValue('--plane-color').trim() || '#1d4ed8', 
		  cs.getPropertyValue('--plane-dark').trim() || '#000105', 
		  (parseFloat(cs.getPropertyValue('--plane-opacity')) || 0.35) * 0.7
		);
		const botPlane = makePlane(
		  0, -yOffset, -5, Math.PI/2.4, 0, 0, 
		  cs.getPropertyValue('--plane-color').trim() || '#1d4ed8', 
		  cs.getPropertyValue('--plane-dark').trim() || '#000105', 
		  parseFloat(cs.getPropertyValue('--plane-opacity')) || 0.35
		);
		scene.add(topPlane);
		scene.add(midPlane);
		scene.add(botPlane);
		
		window.__dxTopPlane = topPlane;
		window.__dxMidPlane = midPlane;
		window.__dxBotPlane = botPlane;
		const clock = new THREE.Clock();
		let lastFrameTime = 0;
		function animate(timestamp) {
		  requestAnimationFrame(animate);
		  if (timestamp - lastFrameTime < 30) return;
		  lastFrameTime = timestamp;
		  
		  const t = clock.getElapsedTime();
		  topPlane.material.uniforms.uTime.value = t * 0.8; 
		  midPlane.material.uniforms.uTime.value = t * 0.6;
		  botPlane.material.uniforms.uTime.value = t * 0.8; 
		  renderer.render(scene, camera);
		}
		requestAnimationFrame(animate);
		window.addEventListener('resize', function(){
		  camera.aspect = window.innerWidth/window.innerHeight;
		  camera.updateProjectionMatrix();
		  renderer.setSize(window.innerWidth, window.innerHeight);
		});
		function retintScene(){
		  const isDark = document.documentElement.classList.contains('dark');
		  if (renderer) renderer.setClearColor(isDark ? 0x000105 : 0xf9fafb, 1);
		  const pColor = isDark ? '#1d4ed8' : '#93c5fd';
		  const pDark = isDark ? '#000105' : '#f9fafb';
		  const pOpacity = isDark ? 0.15 : 0.20;
		  if (botPlane) {
			botPlane.material.uniforms.uHigh.value.set(pColor);
			botPlane.material.uniforms.uLow.value.set(pDark);
			botPlane.material.uniforms.uFade.value = pOpacity;
		  }
		  if (midPlane) {
			midPlane.material.uniforms.uHigh.value.set(pColor);
			midPlane.material.uniforms.uLow.value.set(pDark);
			midPlane.material.uniforms.uFade.value = pOpacity * 0.7;
		  }
		  if (topPlane) {
			 if (!isDark) {
				topPlane.material.uniforms.uLow.value.set('#f9fafb');
				topPlane.material.uniforms.uHigh.value.set('#bfdbfe');
			 } else {
				topPlane.material.uniforms.uLow.value.set('#040914');
				topPlane.material.uniforms.uHigh.value.set('#1e40af');
			 }
		  }
		}
		
		const observer = new MutationObserver(function(mutations) {
			mutations.forEach(function(mutation) {
				if (mutation.attributeName === 'class') {
					retintScene();
				}
			});
		});
		observer.observe(document.documentElement, { attributes: true });
		retintScene();
	  })();
	</script>
`;
const COMMON_TOAST_JS = `
		function showToast(message, type = 'success') {
			const container = document.getElementById('toast-container');
			const toast = document.createElement('div');
			const colors = type === 'error' 
				? 'bg-red-50 dark:bg-red-900/40 border-red-200 dark:border-red-800 text-red-600 dark:text-red-400' 
				: 'bg-green-50 dark:bg-green-900/40 border-green-200 dark:border-green-800 text-green-700 dark:text-green-500';
			toast.className = 'px-4 py-3 border rounded-md shadow-lg font-bold text-sm transform transition-all duration-300 -translate-y-full opacity-0 ' + colors;
			toast.innerText = message;
			container.appendChild(toast);
			requestAnimationFrame(() => {
				toast.classList.remove('-translate-y-full', 'opacity-0');
			});
			setTimeout(() => {
				toast.classList.add('-translate-y-full', 'opacity-0');
				setTimeout(() => toast.remove(), 300);
			}, 3000);
		}
		window.alert = function(message) {
			const msgStr = message ? message.toString() : '';
			if (msgStr.includes('خطا') || msgStr.includes('⚠️') || msgStr.includes('❌')) {
				showToast(msgStr, 'error');
			} else {
				showToast(msgStr, 'success');
			}
		};
`;
const HTML_TEMPLATES = {
	nginx: `<!DOCTYPE html>
<html lang="fa" dir="rtl" class="dark">
<head>
	<meta charset="UTF-8">
	<meta name="viewport" content="width=device-width, initial-scale=1.0">
	<title>دسترسی به پـنـل</title>
	${COMMON_HEAD}
</head>
<body class="bg-gray-50 text-gray-900 dark:bg-amoled-bg dark:text-zinc-100 min-h-screen flex items-center justify-center p-4">
	<div class="w-full max-w-md bg-white dark:bg-amoled-card border border-gray-200 dark:border-amoled-border rounded-md shadow-xl p-8 text-center flex flex-col items-center gap-4 relative z-10">
		<div class="p-4 bg-blue-50 dark:bg-blue-900/20 text-blue-500 rounded-full mb-2">
			<svg class="w-8 h-8" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"></path></svg>
		</div>
		<h2 class="text-xl font-bold text-gray-900 dark:text-white">ورود به پــنــل مدیریت</h2>
		<p class="text-sm text-gray-600 dark:text-gray-400 leading-relaxed mt-2">
			برای ورود به پـنـل، لطفاً عبارت 
			<span class="inline-block px-2 py-1 bg-gray-100 dark:bg-amoled-input border border-gray-200 dark:border-zinc-800 rounded-md font-mono text-blue-500 font-bold mx-1 shadow-sm" dir="ltr">/panel</span> 
			را به انتهای آدرس مرورگر خود اضافه کنید یا روی دکمه زیر کلیک کنید.
		</p>
		<button onclick="window.location.href='/panel'" class="mt-4 w-full py-2.5 bg-transparent border-2 border-green-600 text-green-700 hover:bg-green-900/20 hover:text-green-800 dark:border-green-500 dark:text-green-500 dark:hover:bg-green-900/40 dark:hover:text-green-400 font-medium rounded-md text-sm transition-colors duration-200 shadow-lg font-bold">
			ورود به پـنـل
		</button>
	</div>
	${COMMON_WAVES_SCRIPT}
</body>
</html>`,
	setup: `<!DOCTYPE html>
<html lang="fa" dir="rtl" class="dark">
<head>
	<meta charset="UTF-8">
	<meta name="viewport" content="width=device-width, initial-scale=1.0">
	<title>تعریف رمز عبور پـنـل</title>
	${COMMON_HEAD}
</head>
<body class="bg-gray-50 text-gray-900 dark:bg-amoled-bg dark:text-zinc-100 min-h-screen flex items-center justify-center p-4">
	<div class="w-full max-w-md bg-white dark:bg-amoled-card border border-gray-200 dark:border-amoled-border rounded-md shadow-xl p-6 relative z-10">
		<h2 class="text-xl font-bold mb-2 text-center text-blue-600 dark:text-blue-400">تنظیم رمز عبور جدید</h2>
		<p class="text-sm text-gray-500 dark:text-gray-400 text-center mb-6">این اولین ورود شما به پـنـل مدیریت است. لطفاً رمز عبور خود را تعیین کنید.</p>
		<form onsubmit="handleSetup(event)" class="space-y-4">
			<div>
				<label class="block text-sm font-medium mb-1.5">رمز عبور</label>
				<input type="password" id="password" class="w-full px-3 py-2 bg-gray-50 dark:bg-amoled-input border border-gray-300 dark:border-amoled-border rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 text-sm text-center font-mono" required minlength="4">
			</div>
			<div>
				<label class="block text-sm font-medium mb-1.5">تکرار رمز عبور</label>
				<input type="password" id="confirm-password" class="w-full px-3 py-2 bg-gray-50 dark:bg-amoled-input border border-gray-300 dark:border-amoled-border rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 text-sm text-center font-mono" required minlength="4">
			</div>
			<button type="submit" id="submit-btn" class="w-full py-2.5 bg-transparent border-2 border-green-600 text-green-700 hover:bg-green-900/20 hover:text-green-800 dark:border-green-500 dark:text-green-500 dark:hover:bg-green-900/40 dark:hover:text-green-400 font-medium rounded-md text-sm transition font-bold">ثبت و ورود</button>
		</form>
	</div>
	${COMMON_TOAST_HTML}
	<script>
		${COMMON_TOAST_JS};
		async function handleSetup(event) {
			event.preventDefault();
			const password = document.getElementById('password').value.trim();
			const confirmPassword = document.getElementById('confirm-password').value.trim();
			const btn = document.getElementById('submit-btn');
			if (password !== confirmPassword) {
				alert('⚠️ رمز عبور و تکرار آن مطابقت ندارند!');
				return;
			}
			btn.disabled = true;
			btn.innerText = 'در حال ثبت...';
			try {
				const res = await fetch('/api/setup-password', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ password })
				});
				const data = await res.json();
				if (res.ok && data.success) {
					alert('✅ رمز عبور با موفقیت تنظیم شد. در حال ورود...');
					setTimeout(() => {
						window.location.reload();
					}, 1500);
				} else {
					alert('خطا: ' + (data.error || 'عملیات ناموفق بود'));
				}
			} catch (err) {
				alert('خطا در ارتباط با سرور');
			} finally {
				btn.disabled = false;
				btn.innerText = 'ثبت و ورود';
			}
		}
	</script>
	${COMMON_WAVES_SCRIPT}
</body>
</html>`,
	login: `<!DOCTYPE html>
<html lang="fa" dir="rtl" class="dark">
<head>
	<meta charset="UTF-8">
	<meta name="viewport" content="width=device-width, initial-scale=1.0">
	<title>ورود به پــنــل مدیریت</title>
	${COMMON_HEAD}
</head>
<body class="bg-gray-50 text-gray-900 dark:bg-amoled-bg dark:text-zinc-100 min-h-screen flex items-center justify-center p-4">
	<div class="w-full max-w-md bg-white dark:bg-amoled-card border border-gray-200 dark:border-amoled-border rounded-md shadow-xl p-6 relative z-10">
		<div id="login-section">
			<h2 class="text-xl font-bold mb-6 text-center text-blue-600 dark:text-blue-400">ورود به پـنـل مدیریت</h2>
			<form onsubmit="handleLogin(event)" class="space-y-4">
				<div>
					<label class="block text-sm font-medium mb-1.5">رمز عبور</label>
					<input type="password" id="password" class="w-full px-3 py-2 bg-gray-50 dark:bg-amoled-input border border-gray-300 dark:border-amoled-border rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 text-sm text-center font-mono" required>
				</div>
				<button type="submit" id="submit-btn" class="w-full py-2.5 bg-transparent border-2 border-green-600 text-green-700 hover:bg-green-900/20 hover:text-green-800 dark:border-green-500 dark:text-green-500 dark:hover:bg-green-900/40 dark:hover:text-green-400 font-medium rounded-md text-sm transition font-bold">ورود</button>
			</form>
			<div class="mt-4 text-center">
				<button onclick="toggleRecovery(true)" class="text-xs text-blue-500 hover:text-blue-600 transition font-medium">بازیابی رمز پـنـل</button>
			</div>
		</div>
		<div id="recovery-section" class="hidden">
			<h2 class="text-xl font-bold mb-4 text-center text-orange-600 dark:text-orange-400">بازیابی رمز پـنـل</h2>
			<div class="mb-5 p-3 bg-orange-50 dark:bg-orange-900/20 border border-orange-200 dark:border-orange-800/50 rounded-md text-xs leading-relaxed text-orange-800 dark:text-orange-300">
				برای احراز هویت و اثبات مالکیت پـنـل، از طریق دکمه زیر وارد کلودفلر شوید و توکن دریافتی را کپی کرده و در کادر زیر وارد کنید.
				<a href="https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=%5B%7B%22key%22%3A%22workers_scripts%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22workers_kv_storage%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22d1%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22account_settings%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22workers_subdomain%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22account_analytics%22%2C%22type%22%3A%22read%22%7D%5D&accountId=*&zoneId=all&name=Alis-Deployer-Token" target="_blank" class="mt-3 w-full flex items-center justify-center gap-2 py-2 bg-transparent border-2 border-green-600 text-green-700 hover:bg-green-900/20 hover:text-green-800 dark:border-green-500 dark:text-green-500 dark:hover:bg-green-900/40 dark:hover:text-green-400 rounded-md font-bold transition shadow-md">
					<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14"></path></svg>
					دریافت توکن
				</a>
			</div>
			<form onsubmit="handleRecovery(event)" class="space-y-4">
				<div>
					<input type="password" id="api-token" placeholder="توکن را وارد کنید" class="w-full px-3 py-2 bg-gray-50 dark:bg-amoled-input border border-gray-300 dark:border-amoled-border rounded-md focus:outline-none focus:ring-2 focus:ring-orange-500 text-xs text-center font-mono" required>
				</div>
				<div class="flex gap-2 pt-2">
					<button type="button" onclick="toggleRecovery(false)" class="w-1/3 py-2.5 bg-transparent border-2 border-red-700 text-red-700 hover:bg-red-900/20 hover:text-red-800 dark:border-red-700 dark:text-red-500 dark:hover:bg-red-900/40 dark:hover:text-red-400 font-bold rounded-md text-sm transition shadow-sm">انصراف</button>
					<button type="submit" id="recover-btn" class="w-2/3 py-2.5 bg-transparent border-2 border-green-600 text-green-700 hover:bg-green-900/20 hover:text-green-800 dark:border-green-500 dark:text-green-500 dark:hover:bg-green-900/40 dark:hover:text-green-400 font-medium rounded-md text-sm transition font-bold">بازیابی رمز پـنـل</button>
				</div>
			</form>
		</div>
	</div>
	${COMMON_TOAST_HTML}
	<script>
		${COMMON_TOAST_JS}
		async function handleLogin(event) {
			event.preventDefault();
			const password = document.getElementById('password').value.trim();
			const btn = document.getElementById('submit-btn');
			btn.disabled = true;
			try {
				const res = await fetch('/api/login', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ password })
				});
				const data = await res.json();
				if (res.ok && data.success) {
					window.location.reload();
				} else {
					alert(data.error || '❌ رمز عبور اشتباه است');
				}
			} catch (err) {
				alert('خطا در ارتباط با سرور');
			} finally {
				btn.disabled = false;
			}
		}
		function toggleRecovery(show) {
			document.getElementById('login-section').classList.toggle('hidden', show);
			document.getElementById('recovery-section').classList.toggle('hidden', !show);
		}
		async function handleRecovery(event) {
			event.preventDefault();
			const apiToken = document.getElementById('api-token').value;
			const btn = document.getElementById('recover-btn');
			btn.disabled = true;
			btn.innerText = 'در حال بررسی...';
			try {
				const res = await fetch('/api/recover', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ api_token: apiToken })
				});
				const data = await res.json();
				if (res.ok && data.success) {
					alert('✅ رمز عبور با موفقیت حذف شد. در حال انتقال به صفحه تنظیمات اولیه...');
					setTimeout(() => {
						window.location.reload();
					}, 1500);
				} else {
					alert('❌ ' + (data.error || 'خطا در تایید اطلاعات'));
				}
			} catch (err) {
				alert('خطا در ارتباط با سرور');
			} finally {
				btn.disabled = false;
				btn.innerText = 'بازیابی رمز پـنـل';
			}
		}
	</script>
	${COMMON_WAVES_SCRIPT}
</body>
</html>`,
	panel: `
<!DOCTYPE html>
<html lang="fa" dir="rtl">
<head>
	<meta charset="UTF-8">
	<meta name="viewport" content="width=device-width, initial-scale=1.0">
	<title>A L I S</title>
	<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text y='.9em' font-size='90'>⚡</text></svg>">
	<script>
		const originalWarn = console.warn;
		console.warn = (...args) => {
			if (typeof args[0] === 'string' && args[0].includes('cdn.tailwindcss.com')) return;
			originalWarn(...args);
		};
	</script>
	${COMMON_HEAD}
	<style>
		body { font-family: 'Vazirmatn', sans-serif; }
		/* پرچم‌های SVG برای سازگاری با ویندوز */
		.alis-flag {
			display: inline-block;
			width: 1.35em;
			height: 1em;
			vertical-align: -0.15em;
			border-radius: 2px;
			background-size: cover;
			background-position: 50%;
			background-repeat: no-repeat;
		}
		.alis-flag-globe {
			font-size: 1.1em;
			line-height: 1;
			vertical-align: -0.05em;
		}
		.dark input[type="checkbox"] {
			filter: invert(1) hue-rotate(180deg);
		}
		html.grayscale-active {
			filter: grayscale(100%);
		}
		::-webkit-scrollbar {
			width: 6px;
			height: 6px;
		}
		::-webkit-scrollbar-track {
			background: #f3f4f6; 
			border-radius: 4px;
		}
		::-webkit-scrollbar-thumb {
			background: #d1d5db; 
			border-radius: 4px;
		}
		::-webkit-scrollbar-thumb:hover {
			background: #9ca3af;
		}

		html.dark::-webkit-scrollbar-track,
		.dark *::-webkit-scrollbar-track {
			background: #000105 !important;
		}
		html.dark::-webkit-scrollbar-thumb,
		.dark *::-webkit-scrollbar-thumb {
			background: #102040 !important;
		}
		html.dark::-webkit-scrollbar-thumb:hover,
		.dark *::-webkit-scrollbar-thumb:hover {
			background: #172e5c !important;
		}

		html.dark, .dark * {
			scrollbar-width: thin;
			scrollbar-color: #102040 #000105 !important;
		}
		@media (min-width: 769px) {
			header, main { zoom: 1.18; }
		}
		@media (max-width: 768px) {
			header, main { zoom: 0.90; }
		}
		input[type="number"]::-webkit-outer-spin-button,
		input[type="number"]::-webkit-inner-spin-button {
			-webkit-appearance: none;
			margin: 0;
		}
		input[type="number"] {
			-moz-appearance: textfield;
		}
		:root {
			--bg-tint: rgba(59, 130, 246, 0.03);
			--plane-color: #93c5fd; 
			--plane-dark: #f9fafb;
			--plane-opacity: 0.20;
		}
		.dark {
			--bg-tint: rgba(16, 32, 64, 0.4); 
			--plane-color: #1d4ed8; 
			--plane-dark: #000105;
			--plane-opacity: 0.15;
		}
		.bg-canvas { position: fixed; inset: 0; z-index: 0; pointer-events: none; will-change: transform; transform: translateZ(0); }
		#waves { position: fixed; inset: 0; width: 100%; height: 100%; display: block; }
		.vignette {
			position: fixed; inset: 0; z-index: 2; pointer-events: none;
			background: radial-gradient(ellipse at center, transparent 35%, rgba(255,255,255,0.5) 100%);
		}
		.dark .vignette {
			background: radial-gradient(ellipse at center, transparent 35%, rgba(0,1,5,0.85) 100%);
		}
		.ambient {
			position: fixed; inset: 0; z-index: 1; pointer-events: none;
			background:
				radial-gradient(700px 500px at 12% 20%, var(--bg-tint), transparent 60%),
				radial-gradient(800px 600px at 90% 90%, var(--bg-tint), transparent 60%);
		}
	</style>
</head>
<body class="bg-gray-50 dark:bg-amoled-bg text-gray-900 dark:text-zinc-100 min-h-screen transition-colors duration-200">
	<canvas id="waves" class="bg-canvas"></canvas>
	<header class="border-b border-gray-200 dark:border-amoled-border bg-white/95 dark:bg-amoled-card/95 px-4 py-4 relative z-10">
		<div class="max-w-6xl mx-auto flex flex-col md:flex-row justify-between items-center gap-4">
			<div class="flex flex-row flex-wrap justify-center items-center gap-3 w-full md:w-auto">
				<h1 class="text-lg font-bold flex items-center gap-2" dir="ltr">
					⚡️ A L I S
					<span id="panel-version" class="text-xs px-2 py-0.5 font-semibold bg-blue-100 text-blue-800 dark:bg-blue-900/30 dark:text-blue-400 rounded-full">v1.11.4</span>
				</h1>
				<div class="flex items-center gap-3 bg-gray-100 dark:bg-zinc-800/60 px-3 py-1.5 rounded-full border border-gray-200 dark:border-zinc-800/80 shadow-sm flex-shrink-0 w-fit">
					<a href="https://github.com/aaaaaaaaaa" target="_blank" rel="noopener noreferrer" class="text-gray-600 hover:text-gray-800 dark:text-gray-400 dark:hover:text-gray-200 transition-all transform hover:scale-125 duration-200 flex-shrink-0" title="GitHub">
						<svg class="w-[22px] h-[22px] flex-shrink-0" viewBox="0 0 24 24" fill="currentColor">
							<path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"/>
						</svg>
					</a>
					<a href="https://t.me/aaaaaaaaaa" target="_blank" rel="noopener noreferrer" class="text-sky-500 hover:text-sky-600 dark:hover:text-sky-400 transition-all transform hover:scale-125 duration-200 flex-shrink-0" title="Telegram">
						<svg class="w-[22px] h-[22px] flex-shrink-0" viewBox="0 0 24 24" fill="currentColor">
							<path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm4.64 6.8c-.15 1.58-.8 5.42-1.13 7.19-.14.75-.42 1-.68 1.03-.58.05-1.02-.38-1.58-.75-.88-.58-1.38-.94-2.23-1.5-.99-.65-.35-1.01.22-1.59.15-.15 2.71-2.48 2.76-2.69a.2.2 0 00-.05-.18c-.06-.05-.14-.03-.21-.02-.09.02-1.49.94-4.22 2.79-.4.27-.76.41-1.08.4-.36-.01-1.04-.2-1.55-.37-.63-.2-1.12-.31-1.08-.66.02-.18.27-.36.74-.55 2.92-1.27 4.86-2.11 5.83-2.51 2.78-1.16 3.35-1.36 3.73-1.37.08 0 .27.02.39.12.1.08.13.19.14.27-.01.06.01.24 0 .24z"/>
						</svg>
					</a>
					<a href="https://t.me/aaaaaaaaaa_BOT" target="_blank" rel="noopener noreferrer" class="text-green-500 hover:text-green-600 dark:hover:text-green-400 transition-all transform hover:scale-125 duration-200 flex-shrink-0" title="Bot">
						<svg class="w-[22px] h-[22px] flex-shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
							<path d="M12 8V4H8"/>
							<rect width="16" height="12" x="4" y="8" rx="2"/>
							<path d="M2 14h2"/>
							<path d="M20 14h2"/>
							<path d="M15 13v2"/>
							<path d="M9 13v2"/>
						</svg>
					</a>
				</div>
			</div>
			<div class="flex flex-col items-center gap-2 w-full md:w-auto mt-2 md:mt-0">
			<div class="flex items-center justify-center flex-wrap gap-3 w-full md:w-auto">
				<button onclick="toggleSupportModal(true)" 
						class="p-2 rounded-md 
							   bg-red-50 dark:bg-red-950/30 
							   border border-red-200 dark:border-red-900 
							   hover:bg-red-100 dark:hover:bg-red-900/50 
							   transition-all duration-200 
							   text-red-600 dark:text-red-400 shadow-sm" 
						title="حمایت از ما">
					<svg class="w-5 h-5 animate-pulse" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
						<path stroke-linecap="round" stroke-linejoin="round" d="M21 8.25c0-2.485-2.099-4.5-4.688-4.5-1.935 0-3.597 1.126-4.312 2.733-.715-1.607-2.377-2.733-4.313-2.733C5.1 3.75 3 5.765 3 8.25c0 7.22 9 12 9 12s9-4.78 9-12z" />
					</svg>
				</button>
				<button onclick="toggleInfoModal(true)" 
						class="p-2 rounded-md 
							   bg-purple-50 dark:bg-purple-950/30 
							   border border-purple-200 dark:border-purple-900 
							   hover:bg-purple-100 dark:hover:bg-purple-900/50 
							   transition-all duration-200 
							   text-purple-600 dark:text-purple-400 shadow-sm" 
						title="اطلاعات">
					<svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
						<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"></path>
					</svg>
				</button>
				<button onclick="restartCore()"
						class="p-2 rounded-md 
							   bg-blue-50 dark:bg-blue-950/30 
							   border border-blue-200 dark:border-blue-900 
							   hover:bg-blue-100 dark:hover:bg-blue-900/50 
							   transition-all duration-200 
							   text-blue-600 dark:text-blue-400 shadow-sm" 
						title="ری استارت پـنـل">
					<svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
						<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"></path>
					</svg>
				</button>
				<button id="grayscale-toggle"
						class="p-2 rounded-md
							   bg-zinc-100 dark:bg-zinc-800/80
							   border border-zinc-300 dark:border-zinc-700
							   hover:bg-zinc-200 dark:hover:bg-zinc-700
							   transition-all duration-200
							   text-zinc-600 dark:text-zinc-400 shadow-sm"
						title="حالت سیاه‌سفید">
					<svg class="w-5 h-5" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round">
						<path d="M12 2v20" />
						<path d="M12 2a10 10 0 0 1 0 20Z" fill="currentColor" opacity="0.3" />
						<path d="M12 2a10 10 0 0 0 0 20Z" />
					</svg>
				</button>
				<button id="pwa-install-btn" onclick="triggerPwaInstall()"
						class="p-2 rounded-md
							   bg-gradient-to-r from-indigo-500 to-purple-500
							   hover:from-indigo-600 hover:to-purple-600
							   transition-all duration-300
							   text-white shadow-md hover:shadow-lg hover:shadow-indigo-500/30"
						title="دانلود و نصب اپلیکیشن پنل">
					<svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
						<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 6a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2H6a2 2 0 01-2-2V6zM14 6a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2h-2a2 2 0 01-2-2V6zM4 16a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2H6a2 2 0 01-2-2v-2zM14 16a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2h-2a2 2 0 01-2-2v-2z"></path>
					</svg>
				</button>
			</div>
			<div class="flex items-center justify-center flex-wrap gap-3 w-full md:w-auto">
				<button id="theme-toggle" 
						class="p-2 rounded-md 
							   bg-amber-50 dark:bg-amber-950/30 
							   border border-amber-200 dark:border-amber-900 
							   hover:bg-amber-100 dark:hover:bg-amber-900/50 
							   transition-all duration-200 
							   text-amber-500 dark:text-amber-400 shadow-sm"
						title="تغییر تم">
					<svg id="sun-icon" class="w-5 h-5 hidden dark:block" fill="none" stroke="currentColor" viewBox="0 0 24 24">
						<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 3v1m0 16v1m9-9h-1M4 12H3m15.364-6.364l-.707.707M6.343 17.657l-.707.707m12.728 0l-.707-.707M6.343 6.343l-.707-.707M14 12a2 2 0 11-4 0 2 2 0 014 0z"></path>
					</svg>
					<svg id="moon-icon" class="w-5 h-5 block dark:hidden" fill="none" stroke="currentColor" viewBox="0 0 24 24">
						<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M20.354 15.354A9 9 0 018.646 3.646 9.003 9.003 0 0012 21a9.003 9.003 0 008.354-5.646z"></path>
					</svg>
				</button>
				<button id="update-toggle" onclick="checkForUpdates(true)" 
						class="p-2 rounded-md 
							   bg-green-50 dark:bg-green-950/30 
							   border border-green-200 dark:border-green-900 
							   hover:bg-green-100 dark:hover:bg-green-900/50 
							   transition-all duration-200 
							   text-green-700 dark:text-green-500 
							   relative shadow-sm" 
						title="آپدیت">
					<svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
						<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 11l3-3m0 0l3 3m-3-3v8m0-13a9 9 0 110 18 9 9 0 010-18z"></path>
					</svg>
					<span id="update-badge" class="absolute top-0 right-0 w-2.5 h-2.5 bg-red-500 border-2 border-green-50 dark:border-green-900 rounded-full hidden animate-pulse"></span>
				</button>
				<button onclick="toggleSettingsModal(true)" 
						class="p-2 rounded-md 
							   bg-gray-50 dark:bg-zinc-800/50 
							   border border-gray-200 dark:border-zinc-700 
							   hover:bg-gray-100 dark:hover:bg-zinc-700/80 
							   transition-all duration-200 
							   text-gray-600 dark:text-zinc-400 shadow-sm" 
						title="تنظیمات">
					<svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
						<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z"></path>
						<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"></path>
					</svg>
				</button>
				<button onclick="logoutAdmin()"
					class="p-2 rounded-md 
						   bg-red-50 dark:bg-red-950/30 
						   border border-red-200 dark:border-red-900 
						   hover:bg-red-100 dark:hover:bg-red-900/50 
						   transition-all duration-200 
						   text-red-600 dark:text-red-400 
						   shadow-sm hover:shadow-md"
					title="خروج">
					<svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
						<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1"></path>
					</svg>
				</button>
			</div>
			</div>
		</div>
	</header>
	<main class="max-w-6xl mx-auto px-4 py-8 pb-56 md:pb-32 relative z-10">
<div class="grid grid-cols-2 lg:grid-cols-5 gap-3 mb-6">
	<div class="bg-white dark:bg-amoled-card border border-gray-200 dark:border-amoled-border rounded-md p-2.5 shadow-sm flex flex-col justify-center gap-1 hover:shadow-md hover:border-indigo-400 dark:hover:border-indigo-500/50 transition duration-300 relative overflow-hidden group min-h-[64px]">
		<div class="absolute -right-4 -bottom-4 w-16 h-16 bg-indigo-500/10 rounded-full blur-xl group-hover:scale-150 transition duration-500"></div>
		<div class="flex items-center justify-between relative z-10">
			<span class="text-[11px] sm:text-xs font-semibold text-gray-500 dark:text-zinc-400 whitespace-nowrap">تعداد کل کاربران</span>
			<div class="p-1 bg-indigo-50 dark:bg-indigo-950/30 text-indigo-600 dark:text-indigo-400 rounded-md flex-shrink-0">
				<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0zm6 3a2 2 0 11-4 0 2 2 0 014 0zM7 10a2 2 0 11-4 0 2 2 0 014 0z"></path></svg>
			</div>
		</div>
		<div class="flex items-end justify-between relative z-10 w-full mt-0.5">
			<div class="text-lg font-black text-gray-900 dark:text-zinc-100 transition-all leading-none" id="stat-total-users">0</div>
			<span class="text-[9px] text-indigo-500 dark:text-indigo-400 flex items-center gap-1 font-medium whitespace-nowrap leading-none mb-0.5">
				<span class="w-1 h-1 bg-indigo-500 rounded-full animate-ping"></span>
				کل کاربران تعریف شده
			</span>
		</div>
	</div>
	<div class="bg-white dark:bg-amoled-card border border-gray-200 dark:border-amoled-border rounded-md p-2.5 shadow-sm flex flex-col justify-center gap-1 hover:shadow-md hover:border-green-400 dark:hover:border-green-500/50 transition duration-300 relative overflow-hidden group min-h-[64px]">
		<div class="absolute -right-4 -bottom-4 w-16 h-16 bg-green-500/10 rounded-full blur-xl group-hover:scale-150 transition duration-500"></div>
		<div class="flex items-center justify-between relative z-10">
			<span class="text-[11px] sm:text-xs font-semibold text-gray-500 dark:text-zinc-400 whitespace-nowrap flex items-center gap-1">
				<span>کاربران فعال (آنلاین)</span>
				
			</span>
			<div class="p-1 bg-green-50 dark:bg-green-950/30 text-green-600 dark:text-green-400 rounded-md flex-shrink-0">
				<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M13 10V3L4 14h7v7l9-11h-7z"></path></svg>
			</div>
		</div>
		<div class="flex items-end justify-between relative z-10 w-full mt-0.5">
			<div class="text-lg font-black text-green-600 dark:text-green-400 transition-all leading-none" id="stat-active-users">0</div>
			<span class="text-[9px] text-green-500 dark:text-green-400 flex items-center gap-1 font-medium whitespace-nowrap leading-none mb-0.5">
				<span class="w-1.5 h-1.5 bg-green-500 rounded-full animate-pulse"></span>
				متصل در این لحظه
			</span>
		</div>
	</div>
	<div id="card-cf-requests" class="bg-white dark:bg-amoled-card border border-gray-200 dark:border-amoled-border rounded-md p-2.5 shadow-sm flex flex-col justify-center gap-1 hover:shadow-md hover:border-orange-400 dark:hover:border-orange-500/50 transition duration-300 relative overflow-hidden group min-h-[64px]">
		<div class="absolute -right-4 -bottom-4 w-16 h-16 bg-orange-500/10 rounded-full blur-xl group-hover:scale-150 transition duration-500"></div>
		<div class="flex items-center justify-between relative z-10">
			<span class="text-[11px] sm:text-xs font-semibold text-gray-500 dark:text-zinc-400 whitespace-nowrap">ریکوئست‌های روزانه</span>
			<div class="p-1 bg-orange-50 dark:bg-orange-950/30 text-orange-600 dark:text-orange-400 rounded-md flex-shrink-0">
				<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M3 15a4 4 0 004 4h9a5 5 0 10-.1-9.999 5.002 5.002 0 10-9.78 2.096A4.001 4.001 0 003 15z"></path></svg>
			</div>
		</div>
		<div class="relative z-10 min-w-0 flex-1 w-full mt-0.5">
			<div class="flex items-end justify-between w-full mb-1.5">
				<div class="flex items-baseline gap-1">
					<span class="text-lg font-black text-orange-600 dark:text-orange-400 transition-all leading-none" id="stat-cf-requests">0</span>
					<span class="text-[9px] font-bold text-gray-400 mr-0.5 leading-none">/ 100k</span>
					<button id="cf-warning-btn" onclick="openUsageWarning()" class="hidden flex items-center justify-center w-3 h-3 bg-red-100 dark:bg-red-900/40 text-red-600 dark:text-red-400 rounded-full font-bold text-[9px] animate-bounce shadow-sm border border-red-300 dark:border-red-700 mr-1 leading-none">!</button>
				</div>
				<span class="text-[9px] text-orange-500 dark:text-orange-400 flex items-center gap-1 font-medium whitespace-nowrap leading-none">
					<span>Total: <span id="stat-cf-total">0</span></span>
				</span>
			</div>
			<div class="w-full bg-gray-100 dark:bg-zinc-800 rounded-full h-1">
				<div id="stat-cf-progress" class="bg-orange-500 h-1 rounded-full transition-all duration-500" style="width: 0%"></div>
			</div>
		</div>
	</div>
	<div id="card-d1-usage" class="bg-white dark:bg-amoled-card border border-gray-200 dark:border-amoled-border rounded-md p-2.5 shadow-sm flex flex-col justify-center gap-1 hover:shadow-md hover:border-purple-400 dark:hover:border-purple-500/50 transition duration-300 relative overflow-hidden group min-h-[64px]">
		<div class="absolute -right-4 -bottom-4 w-16 h-16 bg-purple-500/10 rounded-full blur-xl group-hover:scale-150 transition duration-500"></div>
		<div class="flex items-center justify-between relative z-10">
			<span class="text-[11px] sm:text-xs font-semibold text-gray-500 dark:text-zinc-400 whitespace-nowrap">مصرف دیتابیس D1</span>
			<div class="p-1 bg-purple-50 dark:bg-purple-950/30 text-purple-600 dark:text-purple-400 rounded-md flex-shrink-0">
				<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 7v10c0 2.21 3.582 4 8 4s8-1.79 8-4V7M4 7c0 2.21 3.582 4 8 4s8-1.79 8-4M4 7c0-2.21 3.582-4 8-4s8 1.79 8 4m0 5c0 2.21-3.582 4-8 4s-8-1.79-8-4"></path></svg>
			</div>
		</div>
		<div class="relative z-10 min-w-0 flex-1 w-full mt-1">
			<div class="grid grid-cols-2 gap-2 w-full">
				<div class="flex flex-col items-start justify-center">
					<div class="flex items-baseline gap-1">
						<span class="text-sm font-black text-purple-600 dark:text-purple-400 transition-all leading-none" id="stat-d1-writes">0</span>
						<span class="text-[9px] font-bold text-gray-400 leading-none">/ 100k</span>
					</div>
					<span class="text-[9px] font-medium text-gray-500 dark:text-zinc-400 mt-1">نوشتن</span>
				</div>
				<div class="flex flex-col items-end justify-center border-r border-gray-100 dark:border-zinc-800 pr-2">
					<div class="flex items-baseline gap-1">
						<span class="text-sm font-black text-purple-600 dark:text-purple-400 transition-all leading-none" id="stat-d1-reads">0</span>
						<span class="text-[9px] font-bold text-gray-400 leading-none">/ 5M</span>
					</div>
					<span class="text-[9px] font-medium text-gray-500 dark:text-zinc-400 mt-1">خواندن</span>
				</div>
			</div>
		</div>
	</div>
	<div class="bg-white dark:bg-amoled-card border border-gray-200 dark:border-amoled-border rounded-md p-2.5 shadow-sm flex flex-col justify-center gap-1 hover:shadow-md hover:border-blue-400 dark:hover:border-blue-500/50 transition duration-300 relative overflow-hidden group min-h-[64px]">
		<div class="absolute -right-4 -bottom-4 w-16 h-16 bg-blue-500/10 rounded-full blur-xl group-hover:scale-150 transition duration-500"></div>
		<div class="flex items-center justify-between relative z-10">
			<span class="text-[11px] sm:text-xs font-semibold text-gray-500 dark:text-zinc-400 whitespace-nowrap">ترافیک مصرفی سرور</span>
			<div class="p-1 bg-blue-50 dark:bg-blue-950/30 text-blue-600 dark:text-blue-400 rounded-md flex-shrink-0">
				<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M19 11H5m14 0a2 2 0 012 2v6a2 2 0 01-2 2H5a2 2 0 01-2-2v-6a2 2 0 012-2m14 0V9a2 2 0 00-2-2M5 11V9a2 2 0 012-2m0 0V5a2 2 0 012-2h6a2 2 0 012 2v2M7 7h10"></path></svg>
			</div>
		</div>
		<div class="flex items-end justify-between relative z-10 w-full mt-0.5">
			<div class="text-lg font-black text-blue-600 dark:text-blue-400 transition-all whitespace-nowrap leading-none" id="stat-total-usage">0 GB</div>
			<span class="text-[9px] text-blue-500 dark:text-blue-400 flex items-center gap-0.5 font-medium whitespace-nowrap leading-none mb-0.5">
				<svg class="w-2.5 h-2.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M9 19l3 3m0 0l3-3m-3 3V10"></path></svg>
				مجموع
			</span>
		</div>
	</div>
</div>
		<div id="loading-state" class="text-center py-12">
			<span class="text-gray-500 dark:text-gray-400">در حال بارگذاری...</span>
		</div>
		<div id="app-content" class="hidden">
			<div class="mb-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
				<div class="inline-flex p-1 rounded-2xl bg-gray-200/70 dark:bg-zinc-800/70 border border-gray-200 dark:border-zinc-700 w-full sm:w-auto" role="tablist">
					<button type="button" id="seg-inbounds" onclick="switchSection('inbounds')" class="flex-1 sm:flex-initial sm:min-w-[160px] flex items-center justify-center gap-2 px-4 py-2 rounded-xl text-sm font-black transition">
						<span>🔌 اینباندها</span>
						<span id="seg-inbounds-count" class="px-1.5 py-0.5 rounded-md bg-black/10 dark:bg-white/10 text-[10px] font-black">0</span>
					</button>
					<button type="button" id="seg-users" onclick="switchSection('users')" class="flex-1 sm:flex-initial sm:min-w-[160px] flex items-center justify-center gap-2 px-4 py-2 rounded-xl text-sm font-black transition">
						<span>👥 کاربران</span>
						<span id="seg-users-count" class="px-1.5 py-0.5 rounded-md bg-black/10 dark:bg-white/10 text-[10px] font-black">0</span>
					</button>
				</div>
				<div class="flex items-center gap-2 justify-end">
					<button type="button" id="btn-add-inbound" onclick="openInboundCreate()" class="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-green-600 hover:bg-green-700 text-white text-sm font-black shadow-sm transition">
						<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M12 4v16m8-8H4"></path></svg>
						<span>اینباند جدید</span>
					</button>
					<button type="button" id="btn-add-user" onclick="openUserCreate()" class="hidden flex items-center gap-1.5 px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-sm font-black shadow-sm transition">
						<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M12 4v16m8-8H4"></path></svg>
						<span>کاربر جدید</span>
					</button>
				</div>
			</div>
			<section id="section-inbounds">
				<p class="mb-3 text-[11px] font-medium text-gray-500 dark:text-zinc-400 leading-relaxed">اینباند = مجموعه‌ی تنظیمات اتصال (پروتکل، پورت، آی‌پی تمیز، فرگمنت، فینگرپرینت، پروکسی خروجی). هر کاربر هر چندتا اینباند که بهش بدی توی ساب خودش می‌گیره.</p>
				<div id="inbounds-grid" class="grid gap-3 sm:grid-cols-2 lg:grid-cols-3"></div>
				<div id="inbounds-empty" class="hidden p-8 border-2 border-dashed border-gray-300 dark:border-zinc-700 bg-white/60 dark:bg-amoled-card rounded-2xl text-center">
					<p class="text-gray-600 dark:text-zinc-300 font-bold">هنوز اینباندی نساخته‌ای.</p>
					<p class="text-xs text-gray-500 dark:text-zinc-400 mt-1">با دکمه‌ی «اینباند جدید» اولین اینباند رو بساز، بعد کاربر اضافه کن.</p>
				</div>
			</section>
			<section id="section-users" class="hidden">
				<div class="mb-4 flex flex-col md:flex-row gap-2 items-stretch md:items-center bg-white dark:bg-amoled-card border border-gray-200 dark:border-amoled-border rounded-xl p-2.5 shadow-sm">
					<div class="relative flex-1">
						<input type="text" id="user-search" oninput="renderUsers()" placeholder="جستجوی نام کاربری، UUID یا یادداشت..." class="w-full pl-3 pr-8 py-2 bg-gray-50 dark:bg-amoled-input border border-gray-300 dark:border-amoled-border rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/50 text-gray-800 dark:text-zinc-100">
						<div class="absolute inset-y-0 right-0 flex items-center pr-2.5 pointer-events-none text-gray-400">
							<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"></path></svg>
						</div>
					</div>
					<div class="flex items-center gap-2">
						<select id="user-filter" onchange="renderUsers()" class="flex-1 min-w-0 px-2 py-2 bg-gray-50 dark:bg-amoled-input border border-gray-300 dark:border-amoled-border rounded-lg text-xs font-bold text-gray-700 dark:text-zinc-200 focus:outline-none">
							<option value="all">🔍 همه</option>
							<option value="active">✅ فعال</option>
							<option value="disabled">⛔ غیرفعال</option>
							<option value="online">⚡ آنلاین</option>
							<option value="expired">⏳ منقضی / تمام‌شده</option>
						</select>
						<select id="user-sort" onchange="renderUsers()" class="flex-1 min-w-0 px-2 py-2 bg-gray-50 dark:bg-amoled-input border border-gray-300 dark:border-amoled-border rounded-lg text-xs font-bold text-gray-700 dark:text-zinc-200 focus:outline-none">
							<option value="newest">📅 جدیدترین</option>
							<option value="name">🔤 نام کاربری</option>
							<option value="usage-desc">📊 بیشترین مصرف</option>
							<option value="expiry-asc">⏳ نزدیک‌ترین انقضا</option>
						</select>
					</div>
				</div>
				<div id="users-list" class="grid gap-3"></div>
				<div id="users-empty" class="hidden p-8 border-2 border-dashed border-gray-300 dark:border-zinc-700 bg-white/60 dark:bg-amoled-card rounded-2xl text-center">
					<p class="text-gray-600 dark:text-zinc-300 font-bold">کاربری وجود ندارد.</p>
					<p class="text-xs text-gray-500 dark:text-zinc-400 mt-1">با دکمه‌ی «کاربر جدید» یه کاربر بساز و اینباندهاش رو انتخاب کن.</p>
				</div>
			</section>
		</div>
	</main>
<div id="user-edit-modal" class="fixed inset-0 z-50 flex items-center justify-center p-2 sm:p-4 bg-black/75 backdrop-blur-sm opacity-0 pointer-events-none transition-opacity duration-200 ease-out">
	<div class="w-full max-w-2xl bg-white dark:bg-amoled-card border border-gray-200 dark:border-amoled-border rounded-2xl shadow-2xl overflow-hidden transition-[opacity,transform] duration-200 opacity-0 scale-95 ease-out flex flex-col max-h-[92vh] transform-gpu">
		<div class="px-5 py-4 border-b border-gray-200 dark:border-amoled-border flex justify-between items-center bg-gray-50/70 dark:bg-amoled-bg/60">
			<div class="flex items-center gap-3">
				<div class="w-8 h-8 rounded-lg bg-blue-500/10 border border-blue-500/20 text-blue-600 dark:text-blue-400 flex items-center justify-center">
					<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z"></path></svg>
				</div>
				<div>
					<h3 id="um-title" class="font-black text-gray-900 dark:text-zinc-100 text-sm sm:text-base tracking-tight">کاربر جدید</h3>
					<p class="text-[11px] text-gray-500 dark:text-zinc-400 font-medium">هویت اتصال، محدودیت‌ها و اینباندهای کاربر</p>
				</div>
			</div>
			<button type="button" onclick="closeUserModal()" class="p-2 rounded-lg bg-transparent border-2 border-red-500 text-red-600 dark:text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20 transition-all">
				<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"></path></svg>
			</button>
		</div>
		<form id="user-edit-form" class="flex flex-col flex-1 min-h-0 overflow-hidden" onsubmit="saveUser(event)" autocomplete="off">
			<div class="flex-1 overflow-y-auto p-4 sm:p-5 space-y-4 custom-scrollbar overscroll-contain">
				<div class="p-4 bg-gray-50/70 dark:bg-amoled-input/30 border border-gray-200/70 dark:border-amoled-border rounded-xl space-y-3">
					<h4 class="text-xs font-black text-gray-700 dark:text-zinc-200 flex items-center gap-1.5"><span class="w-2 h-2 rounded-full bg-blue-500"></span>حساب کاربری</h4>
					<div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
						<div>
							<label class="block text-[11px] font-bold text-gray-500 dark:text-zinc-400 mb-1">نام کاربری</label>
							<input type="text" id="um-username" dir="ltr" maxlength="32" placeholder="ali_01" class="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/50 text-sm font-semibold text-gray-800 dark:text-zinc-100 shadow-sm">
						</div>
						<div>
							<div class="flex items-center justify-between mb-1">
								<label class="block text-[11px] font-bold text-gray-500 dark:text-zinc-400">رمز (Trojan)</label>
								<button type="button" onclick="alisFillOne('pass')" class="text-[10px] font-bold text-blue-600 dark:text-blue-400">🎲 تصادفی</button>
							</div>
							<input type="text" id="um-password" dir="ltr" maxlength="64" spellcheck="false" class="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/50 text-xs font-mono font-semibold text-gray-800 dark:text-zinc-100 shadow-sm">
						</div>
						<div>
							<div class="flex items-center justify-between mb-1">
								<label class="block text-[11px] font-bold text-gray-500 dark:text-zinc-400">UUID</label>
								<button type="button" onclick="alisFillOne('uuid')" class="text-[10px] font-bold text-blue-600 dark:text-blue-400">🎲 تصادفی</button>
							</div>
							<input type="text" id="um-uuid" dir="ltr" spellcheck="false" placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" class="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/50 text-[11px] font-mono font-semibold text-gray-800 dark:text-zinc-100 shadow-sm">
						</div>
						<div>
							<div class="flex items-center justify-between mb-1">
								<label class="block text-[11px] font-bold text-gray-500 dark:text-zinc-400">Path <span class="font-mono text-gray-400">/stream/aaaaaaaaaa/…</span></label>
								<button type="button" onclick="alisFillOne('path')" class="text-[10px] font-bold text-blue-600 dark:text-blue-400">🎲 تصادفی</button>
							</div>
							<input type="text" id="um-path" dir="ltr" maxlength="32" spellcheck="false" class="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/50 text-xs font-mono font-semibold text-gray-800 dark:text-zinc-100 shadow-sm">
						</div>
					</div>
					<div>
						<label class="block text-[11px] font-bold text-gray-500 dark:text-zinc-400 mb-1">یادداشت (اختیاری)</label>
						<input type="text" id="um-note" maxlength="300" placeholder="مثلاً: دوست علی - اشتراک ماهانه" class="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/50 text-xs font-semibold text-gray-800 dark:text-zinc-100 shadow-sm">
					</div>
					<p id="um-warn" class="hidden text-[10px] font-bold text-amber-700 dark:text-amber-400 bg-amber-50 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-900/40 rounded-lg p-2">⚠️ با تغییر UUID، رمز یا Path، کانفیگ فعلی این کاربر فوراً از کار می‌افته و اتصال‌های زنده‌ش قطع می‌شه؛ ساب‌لینک همون می‌مونه و کلاینت با آپدیت ساب کانفیگ جدید رو می‌گیره.</p>
				</div>
				<div class="p-4 bg-gray-50/70 dark:bg-amoled-input/30 border border-gray-200/70 dark:border-amoled-border rounded-xl space-y-3">
					<h4 class="text-xs font-black text-gray-700 dark:text-zinc-200 flex items-center gap-1.5"><span class="w-2 h-2 rounded-full bg-emerald-500"></span>محدودیت‌ها</h4>
					<div class="grid grid-cols-2 gap-3">
						<div>
							<label class="block text-[11px] font-bold text-gray-500 dark:text-zinc-400 mb-1">حجم (گیگابایت)</label>
							<input type="number" id="um-limit" min="0" step="any" placeholder="نامحدود" class="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/50 text-sm font-semibold text-gray-800 dark:text-zinc-100 shadow-sm">
							<div class="flex gap-1 mt-1.5 flex-wrap">
								<button type="button" onclick="alisQuick('um-limit', 10)" class="px-2 py-0.5 rounded bg-gray-200/70 dark:bg-zinc-800 text-[10px] font-bold text-gray-600 dark:text-zinc-300">10</button>
								<button type="button" onclick="alisQuick('um-limit', 50)" class="px-2 py-0.5 rounded bg-gray-200/70 dark:bg-zinc-800 text-[10px] font-bold text-gray-600 dark:text-zinc-300">50</button>
								<button type="button" onclick="alisQuick('um-limit', 100)" class="px-2 py-0.5 rounded bg-gray-200/70 dark:bg-zinc-800 text-[10px] font-bold text-gray-600 dark:text-zinc-300">100</button>
								<button type="button" onclick="alisQuick('um-limit', '')" class="px-2 py-0.5 rounded bg-gray-200/70 dark:bg-zinc-800 text-[10px] font-bold text-gray-600 dark:text-zinc-300">∞</button>
							</div>
						</div>
						<div>
							<label class="block text-[11px] font-bold text-gray-500 dark:text-zinc-400 mb-1">مدت (روز)</label>
							<input type="number" id="um-expiry" min="0" step="1" placeholder="نامحدود" class="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/50 text-sm font-semibold text-gray-800 dark:text-zinc-100 shadow-sm">
							<div class="flex gap-1 mt-1.5 flex-wrap">
								<button type="button" onclick="alisQuick('um-expiry', 30)" class="px-2 py-0.5 rounded bg-gray-200/70 dark:bg-zinc-800 text-[10px] font-bold text-gray-600 dark:text-zinc-300">30</button>
								<button type="button" onclick="alisQuick('um-expiry', 90)" class="px-2 py-0.5 rounded bg-gray-200/70 dark:bg-zinc-800 text-[10px] font-bold text-gray-600 dark:text-zinc-300">90</button>
								<button type="button" onclick="alisQuick('um-expiry', 365)" class="px-2 py-0.5 rounded bg-gray-200/70 dark:bg-zinc-800 text-[10px] font-bold text-gray-600 dark:text-zinc-300">365</button>
								<button type="button" onclick="alisQuick('um-expiry', '')" class="px-2 py-0.5 rounded bg-gray-200/70 dark:bg-zinc-800 text-[10px] font-bold text-gray-600 dark:text-zinc-300">∞</button>
							</div>
						</div>
						<div>
							<label class="block text-[11px] font-bold text-gray-500 dark:text-zinc-400 mb-1">تعداد درخواست (Request)</label>
							<input type="number" id="um-req-limit" min="0" step="1" placeholder="نامحدود" class="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/50 text-sm font-semibold text-gray-800 dark:text-zinc-100 shadow-sm">
						</div>
						<div>
							<label class="block text-[11px] font-bold text-gray-500 dark:text-zinc-400 mb-1">آی‌پی همزمان</label>
							<input type="number" id="um-ip-limit" min="0" step="1" placeholder="نامحدود" class="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/50 text-sm font-semibold text-gray-800 dark:text-zinc-100 shadow-sm">
						</div>
					</div>
					<label class="flex items-center justify-between gap-3 cursor-pointer select-none p-2.5 rounded-lg border border-gray-200 dark:border-amoled-border bg-white dark:bg-slate-900">
						<span class="text-[11px] font-bold text-gray-700 dark:text-zinc-300">شروع مدت از اولین اتصال</span>
						<span class="relative inline-flex items-center">
							<input type="checkbox" id="um-start-first" class="sr-only peer">
							<span class="w-9 h-5 bg-gray-200 rounded-full peer dark:bg-zinc-700 peer-checked:bg-emerald-600 transition-colors"></span>
							<span class="absolute top-[2px] right-[2px] w-4 h-4 bg-white rounded-full transition-transform peer-checked:-translate-x-4"></span>
						</span>
					</label>
					<label class="flex items-center justify-between gap-3 cursor-pointer select-none p-2.5 rounded-lg border border-gray-200 dark:border-amoled-border bg-white dark:bg-slate-900">
						<span class="text-[11px] font-bold text-gray-700 dark:text-zinc-300">تمدید خودکار حجم / ریکوئست</span>
						<span class="relative inline-flex items-center">
							<input type="checkbox" id="um-auto-reset-toggle" onchange="toggleAutoResetInputs(this.checked)" class="sr-only peer">
							<span class="w-9 h-5 bg-gray-200 rounded-full peer dark:bg-zinc-700 peer-checked:bg-blue-600 transition-colors"></span>
							<span class="absolute top-[2px] right-[2px] w-4 h-4 bg-white rounded-full transition-transform peer-checked:-translate-x-4"></span>
						</span>
					</label>
					<div id="um-auto-reset-box" class="grid grid-cols-2 gap-3 opacity-50 pointer-events-none">
						<div>
							<label class="block text-[10px] font-bold text-gray-500 dark:text-zinc-400 mb-1">هر چند روز حجم صفر بشه</label>
							<input type="number" id="um-auto-reset-vol" min="0" step="1" class="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg text-sm font-semibold text-gray-800 dark:text-zinc-100 focus:outline-none">
						</div>
						<div>
							<label class="block text-[10px] font-bold text-gray-500 dark:text-zinc-400 mb-1">هر چند روز ریکوئست صفر بشه</label>
							<input type="number" id="um-auto-reset-req" min="0" step="1" class="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg text-sm font-semibold text-gray-800 dark:text-zinc-100 focus:outline-none">
						</div>
					</div>
				</div>
				<div class="p-4 bg-gray-50/70 dark:bg-amoled-input/30 border border-gray-200/70 dark:border-amoled-border rounded-xl space-y-3">
					<h4 class="text-xs font-black text-gray-700 dark:text-zinc-200 flex items-center gap-1.5"><span class="w-2 h-2 rounded-full bg-purple-500"></span>اینباندهای کاربر</h4>
					<label class="flex items-center justify-between gap-3 cursor-pointer select-none p-2.5 rounded-lg border border-gray-200 dark:border-amoled-border bg-white dark:bg-slate-900">
						<span class="text-[11px] font-bold text-gray-700 dark:text-zinc-300">همه‌ی اینباندهای فعال (حتی اینباندهای جدیدی که بعداً ساخته می‌شن)</span>
						<span class="relative inline-flex items-center">
							<input type="checkbox" id="um-inb-all" onchange="toggleUserInboundMode(this.checked)" class="sr-only peer" checked>
							<span class="w-9 h-5 bg-gray-200 rounded-full peer dark:bg-zinc-700 peer-checked:bg-purple-600 transition-colors"></span>
							<span class="absolute top-[2px] right-[2px] w-4 h-4 bg-white rounded-full transition-transform peer-checked:-translate-x-4"></span>
						</span>
					</label>
					<div id="um-inb-list" class="hidden grid grid-cols-1 sm:grid-cols-2 gap-2"></div>
					<div class="flex items-center justify-between gap-3">
						<label class="text-[11px] font-bold text-gray-600 dark:text-zinc-300">حداکثر تعداد اینباند در ساب (۰ = بدون محدودیت)</label>
						<input type="number" id="um-max-inb" min="0" step="1" value="0" class="w-24 px-3 py-1.5 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg text-sm font-semibold text-center text-gray-800 dark:text-zinc-100 focus:outline-none">
					</div>
				</div>
				<div id="um-edit-tools" class="hidden p-4 bg-gray-50/70 dark:bg-amoled-input/30 border border-gray-200/70 dark:border-amoled-border rounded-xl space-y-2">
					<h4 class="text-xs font-black text-gray-700 dark:text-zinc-200 flex items-center gap-1.5"><span class="w-2 h-2 rounded-full bg-red-500"></span>عملیات سریع</h4>
					<div class="grid grid-cols-2 gap-2">
						<button type="button" onclick="userReset('volume')" class="py-2 rounded-lg border border-gray-300 dark:border-zinc-700 text-[11px] font-bold text-gray-700 dark:text-zinc-300 hover:bg-gray-50 dark:hover:bg-zinc-800">↺ صفر کردن حجم مصرفی</button>
						<button type="button" onclick="userReset('req')" class="py-2 rounded-lg border border-gray-300 dark:border-zinc-700 text-[11px] font-bold text-gray-700 dark:text-zinc-300 hover:bg-gray-50 dark:hover:bg-zinc-800">↺ صفر کردن ریکوئست</button>
						<button type="button" onclick="userReset('time')" class="py-2 rounded-lg border border-gray-300 dark:border-zinc-700 text-[11px] font-bold text-gray-700 dark:text-zinc-300 hover:bg-gray-50 dark:hover:bg-zinc-800">↺ شروع دوباره‌ی مدت</button>
						<button type="button" onclick="userReset('sub_token')" class="py-2 rounded-lg border border-amber-400 text-[11px] font-bold text-amber-700 dark:text-amber-400 hover:bg-amber-50 dark:hover:bg-amber-900/20">🔑 ساب‌لینک جدید</button>
					</div>
				</div>
				<label class="flex items-center justify-between gap-3 cursor-pointer select-none p-3 rounded-xl border border-gray-200 dark:border-amoled-border bg-gray-50/70 dark:bg-amoled-input/30">
					<span class="text-xs font-black text-gray-700 dark:text-zinc-200">حساب فعال باشد</span>
					<span class="relative inline-flex items-center">
						<input type="checkbox" id="um-active" class="sr-only peer" checked>
						<span class="w-9 h-5 bg-gray-200 rounded-full peer dark:bg-zinc-700 peer-checked:bg-emerald-600 transition-colors"></span>
						<span class="absolute top-[2px] right-[2px] w-4 h-4 bg-white rounded-full transition-transform peer-checked:-translate-x-4"></span>
					</span>
				</label>
			</div>
			<div class="px-4 sm:px-5 py-3 border-t border-gray-200 dark:border-amoled-border bg-gray-50/70 dark:bg-amoled-bg/60 flex gap-2">
				<button type="submit" id="um-submit" class="flex-1 py-2.5 bg-green-600 hover:bg-green-700 text-white font-black rounded-xl text-sm transition">ایجاد کاربر</button>
				<button type="button" onclick="closeUserModal()" class="px-5 py-2.5 bg-transparent border-2 border-red-500 text-red-600 dark:text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20 font-bold rounded-xl text-sm transition">انصراف</button>
			</div>
		</form>
	</div>
</div>
<div id="pwa-install-modal" class="fixed inset-0 z-[120] flex items-center justify-center p-4 bg-black/70 opacity-0 pointer-events-none transition-opacity duration-200 ease-out">
	<div class="w-full max-w-sm bg-white dark:bg-amoled-card border border-green-500/40 rounded-2xl shadow-2xl p-6 transform transition-all scale-95 opacity-0 duration-200 text-center relative overflow-hidden">
		<div class="absolute -right-12 -top-12 w-32 h-32 bg-green-500/10 rounded-full blur-2xl pointer-events-none"></div>
		<div class="flex justify-between items-center mb-4 relative z-10">
			<h3 class="text-sm font-black text-gray-900 dark:text-white flex items-center gap-2">
				<span class="text-lg">📲</span>
				<span id="pwa-modal-title">راهنمای نصب اپلیکیشن آلیس</span>
			</h3>
			<button onclick="togglePwaModal(false)" class="p-1 rounded-md text-gray-400 hover:text-red-500 cursor-pointer transition">
				<svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"></path></svg>
			</button>
		</div>
		<div class="flex items-center gap-3 p-3 bg-green-50/50 dark:bg-green-900/10 rounded-xl border border-green-200/70 dark:border-green-800/50 mb-4 text-right">
			<div class="w-11 h-11 rounded-xl bg-green-50 dark:bg-green-950/60 border-2 border-green-500 flex items-center justify-center text-green-600 dark:text-green-400 flex-shrink-0 shadow-md">
				<svg class="w-6 h-6 text-green-600 dark:text-green-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M13 10V3L4 14h7v7l9-11h-7z"></path></svg>
			</div>
			<div>
				<h4 class="text-xs font-black text-gray-900 dark:text-white">پنل آلیس</h4>
				<span class="text-[10px] text-gray-500 dark:text-zinc-400 block">اپلیکیشن پیشرفته و مستقل وب (PWA)</span>
			</div>
		</div>
		<div id="pwa-instructions-list" class="space-y-2.5 text-right text-xs text-gray-700 dark:text-zinc-300 font-medium leading-relaxed select-none mb-5 max-h-48 overflow-y-auto pr-1">
		</div>
		<button onclick="togglePwaModal(false)" class="w-full py-2.5 bg-transparent border-2 border-green-600 text-green-700 hover:bg-green-900/20 hover:text-green-800 dark:border-green-500 dark:text-green-400 dark:hover:bg-green-900/40 dark:hover:text-green-300 font-bold rounded-xl text-xs transition shadow-sm cursor-pointer active:scale-95">متوجه شدم</button>
	</div>
</div>
<div id="info-modal" class="fixed inset-0 z-[80] flex items-center justify-center p-4 bg-black/60 opacity-0 pointer-events-none transition-all duration-300 ease-out">
	<div class="w-full max-w-md bg-white dark:bg-amoled-card border border-purple-500/50 rounded-md shadow-2xl overflow-hidden p-6 text-center transition-all transform duration-300 opacity-0 scale-95 ease-out flex flex-col">
		
		<div class="inline-flex items-center justify-center w-14 h-14 rounded-full bg-purple-100 dark:bg-purple-900/30 text-purple-500 mb-3 shadow-inner mx-auto flex-shrink-0">
			<svg class="w-7 h-7" fill="none" stroke="currentColor" viewBox="0 0 24 24">
				<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z"></path>
			</svg>
		</div>
		
		<h3 class="font-black text-lg text-gray-900 dark:text-white mb-3">اطلاعیه مهم امنیتی و وضعیت پروژه</h3>
		
		<div class="text-xs text-gray-600 dark:text-gray-300 mb-4 leading-relaxed font-medium text-justify space-y-2">
			<p>
				با کمال تأسف به اطلاع می‌رسانیم که مخزن گیت‌هاب پروژه آلیس به دلیل گزارش‌های کذب و مغرضانه برخی از افراد سودجو و <strong>فروشندگان کانفیگ</strong> مسدود شده است.
			</p>
			<p>
				این شیادین با انتشار شایعات بی‌اساس مبنی بر ناامن بودن پنل یا سرقت اطلاعات، قصد تخریب این پروژه رایگان را دارند تا منافع مالی خود را حفظ کنند.
			</p>
			<p>
				پروژه آلیس همواره بر پایه شفافیت مطلق بنا شده است. برای اثبات این موضوع، سورس‌کد کامل پنل در دسترس شماست. لطفاً به شایعات توجه نکنید و برای اطمینان خاطر، کدها را مستقلاً با ابزارهای هوش مصنوعی بررسی کنید تا به سلامت و امنیت کامل پروژه پی ببرید.
			</p>
			<p class="text-amber-600 dark:text-amber-400 font-bold text-center mt-2 border-t border-gray-100 dark:border-zinc-800/50 pt-2.5">
				ادامه این مسیر و مقابله با این تخریب‌ها برای ما بسیار دشوار شده است. حمایت‌های شما تنها دلگرمی ما برای سرپا نگه داشتن این پروژه است.
			</p>
		</div>
		
		<div class="flex flex-col gap-2 mt-auto">
			<div class="flex flex-col sm:flex-row gap-2 w-full">
				<button onclick="downloadAlisSource()" class="flex-1 py-2 bg-transparent border-2 border-blue-600 text-blue-700 hover:bg-blue-900/20 hover:text-blue-800 dark:border-blue-500 dark:text-blue-400 dark:hover:bg-blue-900/40 dark:hover:text-blue-300 font-bold rounded-md text-[11px] transition duration-300 shadow-sm flex items-center justify-center gap-1.5">
					<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10 20l4-16m4 4l4 4-4 4M6 16l-4-4 4-4"></path></svg>
					دریافت سورس‌کد
				</button>
				
				<button onclick="window.open('https://donatonion.ir-aaaaaaaaaa.workers.dev/', '_blank')" class="flex-1 py-2 bg-transparent border-2 border-green-600 text-green-700 hover:bg-green-900/20 hover:text-green-800 dark:border-green-500 dark:text-green-400 dark:hover:bg-green-900/40 dark:hover:text-green-300 font-bold rounded-md text-[11px] transition duration-300 shadow-sm flex items-center justify-center gap-1.5">
					<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4.318 6.318a4.5 4.5 0 000 6.364L12 20.364l7.682-7.682a4.5 4.5 0 00-6.364-6.364L12 7.636l-1.318-1.318a4.5 4.5 0 00-6.364 0z"></path></svg>
					حمایت از پروژه
				</button>
			</div>
			
			<button onclick="toggleInfoModal(false)" class="w-full py-2.5 bg-transparent border-2 border-purple-600 text-purple-700 hover:bg-purple-900/20 hover:text-purple-800 dark:border-purple-500 dark:text-purple-400 dark:hover:bg-purple-900/40 dark:hover:text-purple-300 font-black rounded-md text-sm transition duration-300 shadow-sm">
				متوجه شدم
			</button>
		</div>
		
	</div>
</div>
<div id="usage-warning-modal" class="fixed inset-0 z-[80] flex items-center justify-center p-4 bg-black/60  opacity-0 pointer-events-none transition-all duration-300 ease-out">
	<div class="w-full max-w-md bg-white dark:bg-amoled-card border border-orange-500/50 rounded-md shadow-2xl overflow-hidden p-6 text-center transition-all transform duration-300 opacity-0 scale-95 ease-out">
		<div class="inline-flex items-center justify-center w-16 h-16 rounded-full bg-orange-100 dark:bg-orange-900/30 text-orange-500 mb-4 shadow-inner">
			<svg class="w-8 h-8" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"></path></svg>
		</div>
		<h3 class="font-black text-xl text-gray-900 dark:text-white mb-2">هشدار محدودیت درخواست روزانه</h3>
		<p class="text-sm text-gray-600 dark:text-gray-400 mb-6 leading-relaxed font-medium">
			درخواست‌های روزانه کلودفلر شما از ۹۰,۰۰۰ عبور کرده است. در صورت عبور از محدودیت رایگان ۱۰۰,۰۰۰ درخواست، دسترسی به پـنـل و اتصالات تا ساعت ۳:۳۰ بامداد (به وقت ایران) قطع خواهد شد.
		</p>
		<button onclick="closeUsageWarning()" class="w-full py-3.5 bg-transparent border-2 border-green-600 text-green-700 hover:bg-green-900/20 hover:text-green-800 dark:border-green-500 dark:text-green-500 dark:hover:bg-green-900/40 dark:hover:text-green-400 font-black rounded-md text-sm transition duration-300 shadow-lg">
			متوجه شدم
		</button>
	</div>
</div>
<div id="global-message-modal" class="fixed inset-0 z-[86] flex items-center justify-center p-4 bg-black/60  opacity-0 pointer-events-none transition-all duration-300 ease-out">
	<div class="w-full max-w-md bg-white dark:bg-amoled-card border border-blue-500/50 rounded-md shadow-2xl overflow-hidden p-6 text-center transition-all transform duration-300 opacity-0 scale-95 ease-out">
		<div class="inline-flex items-center justify-center w-16 h-16 rounded-full bg-blue-100 dark:bg-blue-900/30 text-blue-500 mb-4 shadow-inner">
			<svg class="w-8 h-8" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"></path></svg>
		</div>
		<h3 class="font-black text-xl text-gray-900 dark:text-white mb-4">پیام همگانی</h3>
		<div id="global-message-content" class="mb-6 w-full text-center">
		</div>
		<button id="global-message-close-btn" class="w-full py-3.5 bg-transparent border-2 border-blue-600 text-blue-700 hover:bg-blue-900/20 hover:text-blue-800 dark:border-blue-500 dark:text-blue-500 dark:hover:bg-blue-900/40 dark:hover:text-blue-400 font-black rounded-md text-sm transition duration-300 shadow-lg">
			متوجه شدم
		</button>
	</div>
</div>
	<div id="user-modal" class="fixed inset-0 z-50 flex items-center justify-center p-2 sm:p-4 bg-black/75 backdrop-blur-sm opacity-0 pointer-events-none transition-opacity duration-200 ease-out">
		<div id="user-modal-card" class="w-full max-w-5xl bg-white dark:bg-amoled-card border border-gray-200 dark:border-amoled-border rounded-2xl shadow-2xl overflow-hidden transition-[opacity,transform] duration-200 opacity-0 scale-95 ease-out flex flex-col max-h-[92vh] transform-gpu">
			<div class="px-5 py-4 border-b border-gray-150 dark:border-amoled-border flex justify-between items-center bg-gray-50/70 dark:bg-amoled-bg/60">
				<div class="flex items-center gap-3">
					<div class="w-8 h-8 rounded-lg bg-blue-500/10 border border-blue-500/20 text-blue-600 dark:text-blue-400 flex items-center justify-center font-bold">
						<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z"></path></svg>
					</div>
					<div>
						<h3 id="modal-title" class="font-black text-gray-900 dark:text-zinc-100 text-sm sm:text-base tracking-tight">ایجاد اینباند جدید</h3>
						<p class="text-[11px] text-gray-500 dark:text-zinc-400 font-medium">پروتکل، پورت، آی‌پی تمیز، فرگمنت و پروکسی خروجی</p>
					</div>
				</div>
				<button type="button" onclick="toggleModal(false)" class="p-2 rounded-lg bg-transparent border-2 border-red-500 text-red-600 dark:text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20 transition-all duration-200 shadow-sm" title="بستن">
					<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"></path></svg>
				</button>
			</div>
			<form id="create-user-form" class="flex flex-col flex-1 min-h-0 overflow-hidden" onsubmit="saveInbound(event)">
				<input type="hidden" id="hidden-auto-rotate" value="0">
				<input type="hidden" id="hidden-rotate-time" value="">
				<input type="hidden" id="hidden-ip-operator" value="all">
				<input type="hidden" id="hidden-ip-count" value="20">
				<div class="flex flex-col md:flex-row flex-1 min-h-0 overflow-hidden">
					<div class="w-full md:w-64 bg-gray-50/90 dark:bg-amoled-bg/80 border-b md:border-b-0 md:border-l border-gray-200 dark:border-amoled-border p-3 md:p-4 flex flex-row md:flex-col gap-2 flex-shrink-0 overflow-x-auto md:overflow-x-visible md:justify-between">
						<div class="flex flex-row md:flex-col gap-2 w-full">
							<button type="button" onclick="switchUserTab('tab-user-info')" id="tab-btn-user-info" class="user-modal-tab-btn active flex-1 md:flex-initial flex flex-col sm:flex-row items-center justify-center sm:justify-start gap-1 sm:gap-3 p-1.5 sm:p-3 rounded-xl transition text-center sm:text-right cursor-pointer select-none bg-blue-600/10 dark:bg-blue-500/15 border border-blue-500/30 text-blue-600 dark:text-blue-400 font-bold shadow-sm">
								<div class="flex-shrink-0 w-4 h-4 sm:w-8 sm:h-8 rounded sm:rounded-lg flex items-center justify-center bg-blue-500/15 dark:bg-blue-400/20 text-blue-600 dark:text-blue-300">
									<svg class="w-3 h-3 sm:w-4 sm:h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z"></path></svg>
								</div>
								<div class="hidden sm:block text-right">
									<div class="text-xs font-black">مشخصات اینباند</div>
									<div class="text-[10px] opacity-75 font-normal">نام، پروتکل و امنیت</div>
								</div>
								<span class="sm:hidden text-[10px] sm:text-xs font-bold whitespace-nowrap">مشخصات</span>
							</button>
							<button type="button" onclick="switchUserTab('tab-ports-network')" id="tab-btn-ports-network" class="user-modal-tab-btn flex-1 md:flex-initial flex flex-col sm:flex-row items-center justify-center sm:justify-start gap-1 sm:gap-3 p-1.5 sm:p-3 rounded-xl transition text-center sm:text-right cursor-pointer select-none bg-transparent hover:bg-gray-100 dark:hover:bg-amoled-input/50 border border-transparent text-gray-600 dark:text-zinc-400 font-medium">
								<div class="flex-shrink-0 w-4 h-4 sm:w-8 sm:h-8 rounded sm:rounded-lg flex items-center justify-center bg-gray-200/60 dark:bg-slate-900 text-gray-500 dark:text-zinc-400">
									<svg class="w-3 h-3 sm:w-4 sm:h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M21 12a9 9 0 01-9 9m9-9a9 9 0 00-9-9m9 9H3m9 9a9 9 0 01-9-9m9 9c1.657 0 3-4.03 3-9s-1.343-9-3-9m0 18c-1.657 0-3-4.03-3-9s1.343-9 3-9m-9 9a9 9 0 019-9"></path></svg>
								</div>
								<div class="hidden sm:block text-right">
									<div class="text-xs font-black">پورت‌های اتصال و شبکه</div>
									<div class="text-[10px] opacity-75 font-normal">پورت‌ها، آی‌پی تمیز و فرگمنت</div>
								</div>
								<span class="sm:hidden text-[10px] sm:text-xs font-bold whitespace-nowrap">پورت و IP</span>
							</button>
							<button type="button" onclick="switchUserTab('tab-proxy-settings')" id="tab-btn-proxy-settings" class="user-modal-tab-btn flex-1 md:flex-initial flex flex-col sm:flex-row items-center justify-center sm:justify-start gap-1 sm:gap-3 p-1.5 sm:p-3 rounded-xl transition text-center sm:text-right cursor-pointer select-none bg-transparent hover:bg-gray-100 dark:hover:bg-amoled-input/50 border border-transparent text-gray-600 dark:text-zinc-400 font-medium">
								<div class="flex-shrink-0 w-4 h-4 sm:w-8 sm:h-8 rounded sm:rounded-lg flex items-center justify-center bg-gray-200/60 dark:bg-slate-900 text-gray-500 dark:text-zinc-400">
									<svg class="w-3 h-3 sm:w-4 sm:h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z"></path></svg>
								</div>
								<div class="hidden sm:block text-right">
									<div class="text-xs font-black">تنظیم پروکسی و کشور</div>
									<div class="text-[10px] opacity-75 font-normal">آی‌پی ثابت و زنجیره اتصال</div>
								</div>
								<span class="sm:hidden text-[10px] sm:text-xs font-bold whitespace-nowrap">پروکسی</span>
							</button>
						</div>
						
						<div class="hidden md:flex flex-col gap-2 mt-auto pt-4 border-t border-gray-200 dark:border-amoled-border w-full">
							<button type="submit" id="submit-btn-desktop" class="w-full py-2.5 bg-transparent border-2 border-green-600 text-green-600 dark:text-green-500 hover:bg-green-50 dark:hover:bg-green-900/20 font-black rounded-xl text-sm transition shadow-lg flex items-center justify-center gap-1.5 cursor-pointer">
								<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7"></path></svg>
								<span>ایجاد اینباند</span>
							</button>
							<button type="button" onclick="toggleModal(false)" class="w-full py-2 bg-transparent border-2 border-red-600 text-red-600 dark:text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20 font-bold rounded-xl text-xs transition shadow-sm">
								انصراف
							</button>
						</div>
					</div>
					<div class="flex-1 p-4 sm:p-6 overflow-y-auto max-h-[72vh] space-y-4 custom-scrollbar overscroll-contain">
						
						<div id="tab-user-info" class="user-tab-panel space-y-4">
							<div class="p-4 bg-gray-50/70 dark:bg-amoled-input/30 border border-gray-200/70 dark:border-amoled-border rounded-xl space-y-3">
								<div class="flex items-center justify-between">
									<label class="text-xs font-black text-gray-700 dark:text-zinc-200 flex items-center gap-1.5"><span class="w-2 h-2 rounded-full bg-blue-500"></span>نام اینباند</label>
									<button type="button" onclick="autoFillUsernameFromCountry()" class="text-[10px] font-bold text-blue-600 dark:text-blue-400">🎲 نام پیشنهادی</button>
								</div>
								<input type="text" id="input-name" maxlength="40" placeholder="مثلاً: Netherlands-Fast" class="w-full px-3 py-2.5 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/50 text-sm font-semibold text-gray-800 dark:text-zinc-100 shadow-sm">
								<p class="text-[10px] font-medium text-gray-500 dark:text-zinc-400">این اسم توی اسم کانفیگ‌های کلاینت دیده می‌شه.</p>
							</div>
							<div class="p-4 bg-gray-50/70 dark:bg-amoled-input/30 border border-gray-200/70 dark:border-amoled-border rounded-xl space-y-3">
								<label class="text-xs font-black text-gray-700 dark:text-zinc-200 flex items-center gap-1.5"><span class="w-2 h-2 rounded-full bg-emerald-500"></span>پروتکل‌های اتصال (حداقل یکی الزامیه)</label>
								<div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
									<label class="flex items-center justify-between gap-3 p-3 rounded-lg border border-gray-200 dark:border-amoled-border bg-white dark:bg-slate-900 cursor-pointer">
										<span>
											<span class="text-xs font-black text-gray-800 dark:text-zinc-200 block">پروتکل VLESS</span>
											<span class="text-[10px] font-medium text-gray-500 dark:text-zinc-400">سبک و پرسرعت</span>
										</span>
										<input type="checkbox" id="input-proto-vless" checked onchange="handleProtocolChange(this)" class="w-4 h-4 rounded cursor-pointer" style="filter: none !important; accent-color: #16a34a !important;">
									</label>
									<label class="flex items-center justify-between gap-3 p-3 rounded-lg border border-gray-200 dark:border-amoled-border bg-white dark:bg-slate-900 cursor-pointer">
										<span>
											<span class="text-xs font-black text-gray-800 dark:text-zinc-200 block">پروتکل Trojan</span>
											<span class="text-[10px] font-medium text-gray-500 dark:text-zinc-400">امنیتی پیشرفته</span>
										</span>
										<input type="checkbox" id="input-proto-trojan" onchange="handleProtocolChange(this)" class="w-4 h-4 rounded cursor-pointer" style="filter: none !important; accent-color: #16a34a !important;">
									</label>
								</div>
							</div>
							<div class="p-4 bg-gray-50/70 dark:bg-amoled-input/30 border border-gray-200/70 dark:border-amoled-border rounded-xl space-y-3">
								<label class="text-xs font-black text-gray-700 dark:text-zinc-200 flex items-center gap-1.5"><span class="w-2 h-2 rounded-full bg-amber-500"></span>امنیت اتصال</label>
								<div>
									<label class="block text-[11px] font-bold text-gray-500 dark:text-zinc-400 mb-1">فینگرپرینت TLS</label>
									<select id="fingerprint-select" class="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/50 text-xs font-semibold text-gray-700 dark:text-zinc-300 cursor-pointer shadow-sm">
										<option value="chrome">🌐 Chrome</option>
										<option value="firefox">🦊 Firefox</option>
										<option value="safari">🧭 Safari</option>
										<option value="ios">📱 iOS</option>
										<option value="android">🤖 Android</option>
										<option value="edge">🌀 Edge</option>
										<option value="360">🔒 360 Browser</option>
										<option value="qq">💬 QQ Browser</option>
										<option value="random">🎲 Random</option>
										<option value="randomized">🎭 Dynamic</option>
										<option value="unsafe" selected>🚀 Unsafe (پیشنهادی)</option>
									</select>
								</div>
								<div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
									<label class="flex items-center justify-between gap-3 p-2.5 rounded-lg border border-gray-200 dark:border-amoled-border bg-white dark:bg-slate-900 cursor-pointer">
										<span class="text-[11px] font-bold text-gray-700 dark:text-zinc-300">🔞 مسدودسازی سایت‌های غیراخلاقی</span>
										<span class="relative inline-flex items-center">
											<input type="checkbox" id="input-block-porn" class="sr-only peer">
											<span class="w-8 h-4 bg-gray-200 rounded-full peer dark:bg-zinc-700 peer-checked:bg-red-500 transition-colors"></span>
											<span class="absolute top-[2px] right-[2px] w-3 h-3 bg-white rounded-full transition-transform peer-checked:-translate-x-4"></span>
										</span>
									</label>
									<label class="flex items-center justify-between gap-3 p-2.5 rounded-lg border border-gray-200 dark:border-amoled-border bg-white dark:bg-slate-900 cursor-pointer">
										<span class="text-[11px] font-bold text-gray-700 dark:text-zinc-300">🚫 مسدودسازی تبلیغات اینترنتی</span>
										<span class="relative inline-flex items-center">
											<input type="checkbox" id="input-block-ads" class="sr-only peer">
											<span class="w-8 h-4 bg-gray-200 rounded-full peer dark:bg-zinc-700 peer-checked:bg-amber-500 transition-colors"></span>
											<span class="absolute top-[2px] right-[2px] w-3 h-3 bg-white rounded-full transition-transform peer-checked:-translate-x-4"></span>
										</span>
									</label>
								</div>
							</div>
						</div>
						
						<div id="tab-ports-network" class="user-tab-panel hidden space-y-4">
							<div class="p-4 bg-gray-50/70 dark:bg-amoled-input/30 border border-gray-200/70 dark:border-amoled-border rounded-xl space-y-3">
								<h4 class="text-xs font-black text-gray-700 dark:text-zinc-300 flex items-center gap-1.5">
									<span class="w-2 h-2 rounded-full bg-blue-500"></span>
									<span>پورت‌های اتصال VLESS</span>
								</h4>
								<div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
									<div class="p-3 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg flex flex-col">
										<div class="flex items-center gap-1.5 mb-2 pb-1.5 border-b border-gray-100 dark:border-amoled-border">
											<span class="w-2 h-2 rounded-full bg-blue-500"></span>
											<span class="text-[11px] font-bold text-blue-600 dark:text-blue-400">TLS PORT (رمزنگاری شده)</span>
										</div>
										<div class="grid grid-cols-3 gap-1.5 flex-1 content-start" id="tls-ports-list"></div>
									</div>
									<div class="p-3 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg flex flex-col">
										<div class="flex items-center gap-1.5 mb-2 pb-1.5 border-b border-gray-100 dark:border-amoled-border">
											<span class="w-2 h-2 rounded-full bg-amber-500"></span>
											<span class="text-[11px] font-bold text-amber-600 dark:text-amber-400">Non-TLS PORT (بدون رمزنگاری)</span>
										</div>
										<div class="grid grid-cols-3 gap-1.5 flex-1 content-start" id="nontls-ports-list"></div>
									</div>
								</div>
								<div class="p-3 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg space-y-1.5">
									<label class="block text-[11px] font-bold text-emerald-600 dark:text-emerald-400 flex items-center gap-1.5">
										<span class="w-2 h-2 rounded-full bg-emerald-500"></span>
										<span>پورت‌های دلخواه و سفارشی (با فاصله جدا کنید)</span>
									</label>
									<input type="text" id="input-custom-ports" placeholder="مثال: 8080 2096 8443 5000" dir="ltr" class="w-full px-3 py-2 bg-gray-50 dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/50 text-xs font-mono text-gray-800 dark:text-zinc-100 transition shadow-sm">
								</div>
							</div>
							
							<div class="p-4 bg-gray-50/70 dark:bg-amoled-input/30 border border-gray-200/70 dark:border-amoled-border rounded-xl space-y-3">
								<div class="flex items-center justify-between flex-wrap gap-2">
									<h4 class="text-xs font-black text-gray-700 dark:text-zinc-300 flex items-center gap-1.5">
										<span class="w-2 h-2 rounded-full bg-sky-500"></span>
										<span>آی‌پی‌های تمیز کلودفلر (Clean IPs)</span>
									</h4>
									<div class="flex items-center gap-1.5">
										<button type="button" onclick="openIpScannerModal()" class="px-2.5 py-1 bg-transparent border-2 border-sky-500 text-sky-600 dark:text-sky-500 hover:bg-sky-50 dark:hover:bg-sky-900/20 rounded-md text-[11px] font-bold transition flex items-center gap-1 shadow-sm">
											<svg class="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 10V3L4 14h7v7l9-11h-7z"></path></svg>
											<span>اسکنر آی‌پی</span>
										</button>
										<button type="button" onclick="openIpSelectorModal()" class="px-2.5 py-1 bg-transparent border-2 border-amber-500 text-amber-600 dark:text-amber-500 hover:bg-amber-50 dark:hover:bg-amber-900/20 rounded-md text-[11px] font-bold transition flex items-center gap-1 shadow-sm">
											<svg class="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 11H5m14 0a2 2 0 012 2v6a2 2 0 01-2 2H5a2 2 0 01-2-2v-6a2 2 0 012-2m14 0V9a2 2 0 00-2-2M5 11V9a2 2 0 012-2m0 0V5a2 2 0 012-2h6a2 2 0 012 2v2M7 7h10"></path></svg>
										<span>مخزن آی‌پی</span>
										</button>
									</div>
								</div>
								<textarea id="input-ips" placeholder="104.16.0.1&#10;104.17.0.1&#10;162.159.192.1" class="w-full h-24 px-3 py-2.5 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/50 text-xs font-mono text-gray-800 dark:text-zinc-100 placeholder-gray-400 transition resize-none shadow-sm"></textarea>
	
								<div class="flex items-center justify-between p-3 mt-2 bg-emerald-50/50 dark:bg-emerald-900/10 border border-emerald-200/60 dark:border-emerald-800/40 rounded-lg shadow-sm">
									<div class="flex items-center gap-2">
										<svg class="w-4 h-4 text-emerald-600 dark:text-emerald-500 animate-pulse" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"></path></svg>
										<div>
											<span class="text-xs font-black text-gray-800 dark:text-zinc-200">تعویض خودکار آی‌پی (توصیه می‌شود)</span>
											<span class="text-[10px] text-gray-500 dark:text-zinc-400 block font-normal mt-0.5">جابجایی آی‌پی‌ها با هر بار رفرش کلاینت</span>
										</div>
									</div>
									<label class="relative inline-flex items-center cursor-pointer select-none">
										<input type="checkbox" id="input-auto-rotate-ip-toggle" class="sr-only peer" checked>
										<div class="w-9 h-5 bg-gray-300 peer-focus:outline-none rounded-full peer dark:bg-zinc-700 peer-checked:bg-emerald-600 transition-colors after:content-[''] after:absolute after:top-[2px] after:right-[2px] after:bg-white after:rounded-full after:h-4 after:w-4 after:transition-transform peer-checked:after:-translate-x-[16px]"></div>
									</label>
								</div>
							</div>
							
							<div class="bg-gradient-to-b from-blue-50/50 to-indigo-50/20 dark:from-amoled-input/50 dark:to-amoled-bg/50 border border-blue-200/70 dark:border-amoled-border rounded-2xl overflow-hidden shadow-sm">
								<div class="flex items-center justify-between p-4 cursor-pointer" onclick="document.getElementById('input-frag-toggle').click()">
									<div class="flex items-center gap-2.5">
										<div class="w-8 h-8 rounded-xl bg-blue-500/10 dark:bg-blue-500/20 border border-blue-500/30 flex items-center justify-center text-blue-600 dark:text-blue-400 font-bold shadow-sm">
											<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 10V3L4 14h7v7l9-11h-7z"></path></svg>
										</div>
										<div>
											<span class="text-xs font-black text-gray-900 dark:text-zinc-100 flex items-center gap-1.5">
												<span>فرگمنت ضد فیلترینگ</span>
											</span>
											<span class="text-[10px] text-gray-500 dark:text-zinc-400 block font-normal mt-0.5">تجزیه پکت‌های اتصال برای عبور تضمینی</span>
										</div>
									</div>
									<div class="flex items-center gap-2" onclick="event.stopPropagation()">
										<label class="relative inline-flex items-center cursor-pointer select-none">
											<input type="checkbox" id="input-frag-toggle" onchange="toggleFragInputs(this.checked)" checked class="sr-only peer">
											<div class="w-10 h-5 bg-gray-200 peer-focus:outline-none rounded-full peer dark:bg-zinc-700 peer-checked:bg-blue-600 transition-colors after:content-[''] after:absolute after:top-[2px] after:right-[2px] after:bg-white after:rounded-full after:h-4 after:w-4 after:transition-transform peer-checked:after:-translate-x-[20px]"></div>
										</label>
										<svg id="frag-settings-icon" class="w-4 h-4 text-blue-600 dark:text-blue-400 transition-transform duration-300 rotate-180" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7"></path></svg>
									</div>
								</div>
								<div id="frag-inputs-container" class="p-4 pt-0 space-y-3.5 transition-all duration-300">
									<div class="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2.5 border-t border-blue-100 dark:border-amoled-border transition-all duration-200">
										<div>
											<label class="block text-[10px] font-bold text-gray-600 dark:text-zinc-300 mb-1 flex items-center justify-between">
												<span>طول فرگمنت (Length)</span>
												<span class="text-[9px] text-gray-400">بایت‌های تقسیم پکت</span>
											</label>
											<input type="text" id="input-frag-len" value="200-3000" class="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500/50 text-xs font-mono text-center text-gray-800 dark:text-zinc-100 transition shadow-sm" dir="ltr" placeholder="مثال: 10-30 یا 200-3000">
										</div>
										<div>
											<label class="block text-[10px] font-bold text-gray-600 dark:text-zinc-300 mb-1 flex items-center justify-between">
												<span>بازه فرگمنت (Interval ms)</span>
												<span class="text-[9px] text-gray-400">تاخیر میلی‌ثانیه</span>
											</label>
											<input type="text" id="input-frag-int" value="1-2" class="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500/50 text-xs font-mono text-center text-gray-800 dark:text-zinc-100 transition shadow-sm" dir="ltr" placeholder="مثال: 1-2 یا 2-5">
										</div>
									</div>
									<div class="pt-2 border-t border-blue-100/80 dark:border-amoled-border space-y-2">
										<div class="flex items-center justify-between">
											<span class="text-[11px] font-black text-gray-800 dark:text-zinc-200 flex items-center gap-1.5">
												<span class="w-2 h-2 rounded-full bg-emerald-500 animate-ping"></span>
												<span>تنظیمات پیشنهادی فرگمنت برای اپراتورها (کلیک برای اعمال خودکار):</span>
											</span>
										</div>
										<div class="grid grid-cols-1 sm:grid-cols-4 gap-2">
											<button type="button" onclick="applyFragPreset('mci', this)" class="frag-preset-card group p-2.5 rounded-xl border border-teal-300/80 dark:border-teal-800/70 bg-white dark:bg-slate-950 hover:border-teal-500 dark:hover:border-teal-500 hover:shadow-md hover:shadow-teal-500/10 text-right transition-all flex flex-col justify-between cursor-pointer">
												<div class="flex items-center justify-between mb-1.5">
													<span class="text-xs font-black text-teal-700 dark:text-teal-300 flex items-center gap-1.5">
														<span class="w-2 h-2 rounded-full bg-teal-500"></span>
														همراه اول (MCI)
													</span>
													<span class="text-[9px] px-1.5 py-0.5 rounded bg-teal-500/10 text-teal-600 dark:text-teal-400 font-mono font-bold whitespace-nowrap">10-30</span>
												</div>
												<p class="text-[10px] text-teal-600/90 dark:text-teal-400/80 font-medium leading-tight">شکستن پکت + تاخیر ۲-۵ ms</p>
											</button>
											<button type="button" onclick="applyFragPreset('irancell', this)" class="frag-preset-card group p-2.5 rounded-xl border border-amber-300/80 dark:border-amber-800/70 bg-white dark:bg-slate-950 hover:border-amber-500 dark:hover:border-amber-500 hover:shadow-md hover:shadow-amber-500/10 text-right transition-all flex flex-col justify-between cursor-pointer">
												<div class="flex items-center justify-between mb-1.5">
													<span class="text-xs font-black text-amber-700 dark:text-amber-300 flex items-center gap-1.5">
														<span class="w-2 h-2 rounded-full bg-amber-500"></span>
														ایرانسل (MTN)
													</span>
													<span class="text-[9px] px-1.5 py-0.5 rounded bg-amber-500/10 text-amber-600 dark:text-amber-400 font-mono font-bold whitespace-nowrap">100-200</span>
												</div>
												<p class="text-[10px] text-amber-600/90 dark:text-amber-400/80 font-medium leading-tight">پایداری 4G/5G + تاخیر ۵-۱۰ ms</p>
											</button>
											<button type="button" onclick="applyFragPreset('rightel', this)" class="frag-preset-card group p-2.5 rounded-xl border border-fuchsia-300/80 dark:border-fuchsia-800/70 bg-white dark:bg-slate-950 hover:border-fuchsia-500 dark:hover:border-fuchsia-500 hover:shadow-md hover:shadow-fuchsia-500/10 text-right transition-all flex flex-col justify-between cursor-pointer">
												<div class="flex items-center justify-between mb-1.5">
													<span class="text-xs font-black text-fuchsia-700 dark:text-fuchsia-300 flex items-center gap-1.5">
														<span class="w-2 h-2 rounded-full bg-fuchsia-500"></span>
														رایتل (Rightel)
													</span>
													<span class="text-[9px] px-1.5 py-0.5 rounded bg-fuchsia-500/10 text-fuchsia-600 dark:text-fuchsia-400 font-mono font-bold whitespace-nowrap">50-100</span>
												</div>
												<p class="text-[10px] text-fuchsia-600/90 dark:text-fuchsia-400/80 font-medium leading-tight">بهینه ۳G/4G + تاخیر ۲-۵ ms</p>
											</button>
											<button type="button" onclick="applyFragPreset('tci', this)" class="frag-preset-card group p-2.5 rounded-xl border border-indigo-300/80 dark:border-indigo-800/70 bg-white dark:bg-slate-950 hover:border-indigo-500 dark:hover:border-indigo-500 hover:shadow-md hover:shadow-indigo-500/10 text-right transition-all flex flex-col justify-between cursor-pointer">
												<div class="flex items-center justify-between mb-1.5">
													<span class="text-xs font-black text-indigo-700 dark:text-indigo-300 flex items-center gap-1.5">
														<span class="w-2 h-2 rounded-full bg-indigo-500"></span>
														مخابرات / ثابت
													</span>
													<span class="text-[9px] px-1.5 py-0.5 rounded bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 font-mono font-bold whitespace-nowrap">50-200</span>
												</div>
												<p class="text-[10px] text-indigo-600/90 dark:text-indigo-400/80 font-medium leading-tight">آسیاتک، فیبر و ... + تاخیر ۱-۳ ms</p>
											</button>
										</div>
										<button type="button" onclick="applyFragPreset('gaming', this)" class="frag-preset-card w-full p-2.5 rounded-xl border border-emerald-300/80 dark:border-emerald-800/70 bg-white dark:bg-slate-950 hover:border-emerald-500 dark:hover:border-emerald-500 hover:shadow-md hover:shadow-emerald-500/10 transition-all flex items-center justify-between text-xs font-bold text-emerald-700 dark:text-emerald-300 cursor-pointer">
											<div class="flex items-center gap-2">
												<span class="text-base">🚀</span>
												<span>حالت فوق سریع (طول ۲۰۰-۳۰۰۰ | تاخیر ۱-۲ ms)</span>
											</div>
											<span class="text-[10px] px-2 py-0.5 rounded-md bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 font-black whitespace-nowrap">پینگ پایین</span>
										</button>
									</div>
								</div>
							</div>
							
							<div class="border border-purple-200 dark:border-amoled-border rounded-xl overflow-hidden shadow-sm">
								<div class="flex items-center justify-between p-3.5 bg-purple-50/60 dark:bg-amoled-input/30 cursor-pointer" onclick="document.getElementById('input-advanced-settings-toggle').click()">
									<div class="flex items-center gap-2">
										<svg class="w-4 h-4 text-purple-600 dark:text-purple-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z"></path><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"></path></svg>
										<span class="text-xs font-black text-purple-900 dark:text-purple-300">تنظیمات پیشرفته بهینه سازی</span>
										
									</div>
									<div class="flex items-center gap-2" onclick="event.stopPropagation()">
										<label class="relative inline-flex items-center cursor-pointer select-none">
											<input type="checkbox" id="input-advanced-settings-toggle" onchange="toggleAdvancedSettingsInputs(this.checked)" class="sr-only peer">
											<div class="w-8 h-4 bg-gray-200 peer-focus:outline-none rounded-full peer dark:bg-zinc-700 peer-checked:bg-purple-600 transition-colors after:content-[''] after:absolute after:top-[2px] after:right-[2px] after:bg-white after:rounded-full after:h-3 after:w-3 after:transition-transform peer-checked:after:-translate-x-[16px]"></div>
										</label>
										<svg id="advanced-settings-icon" class="w-4 h-4 text-purple-600 dark:text-purple-400 transition-transform duration-300" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7"></path></svg>
									</div>
								</div>
								<div id="advanced-settings-container" class="hidden opacity-50 pointer-events-none transition-opacity duration-300 p-4 border-t border-purple-100 dark:border-amoled-border space-y-3 bg-white dark:bg-slate-900">
									<div>
										<label class="block text-[10px] font-bold text-gray-500 dark:text-zinc-400 mb-1">Advanced Fragment (fm JSON)</label>
										<input type="text" id="input-advanced-frag" placeholder="&#123;&quot;tcp&quot;: [&#123;&quot;type&quot;: &quot;fragment&quot;..." dir="ltr" class="w-full px-3 py-2 bg-gray-50 dark:bg-amoled-input border border-gray-200 dark:border-amoled-border rounded-lg focus:outline-none focus:ring-1 focus:ring-purple-500 text-[10px] font-mono text-gray-800 dark:text-zinc-100 placeholder-gray-400">
									</div>
									<div>
										<label class="block text-[10px] font-bold text-gray-500 dark:text-zinc-400 mb-1">Cipher Suites (cs)</label>
										<input type="text" id="input-cipher-suites" placeholder="TLS_AES_256_GCM_SHA384..." dir="ltr" class="w-full px-3 py-2 bg-gray-50 dark:bg-amoled-input border border-gray-200 dark:border-amoled-border rounded-lg focus:outline-none focus:ring-1 focus:ring-purple-500 text-[10px] font-mono text-gray-800 dark:text-zinc-100 placeholder-gray-400">
									</div>
									<div>
										<label class="block text-[10px] font-bold text-gray-500 dark:text-zinc-400 mb-1">TLS Mask (Custom SNI / Host)</label>
										<input type="text" id="input-tls-mask" placeholder="www.speedtest.net" dir="ltr" class="w-full px-3 py-2 bg-gray-50 dark:bg-amoled-input border border-gray-200 dark:border-amoled-border rounded-lg focus:outline-none focus:ring-1 focus:ring-purple-500 text-[10px] font-mono text-gray-800 dark:text-zinc-100 placeholder-gray-400">
									</div>
									<div>
										<label class="block text-[10px] font-bold text-gray-500 dark:text-zinc-400 mb-1">ECH (فرمت: SNI+DoH)</label>
										<input type="text" id="input-ech-config" placeholder="cloudflare-ech.com+https://8.8.8.8/dns-query" dir="ltr" class="w-full px-3 py-2 bg-gray-50 dark:bg-amoled-input border border-gray-200 dark:border-amoled-border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/50 text-xs font-mono text-gray-800 dark:text-zinc-100">
										<button type="button" onclick="document.getElementById('input-ech-config').value='cloudflare-ech.com+https://8.8.8.8/dns-query'" class="mt-1 text-[10px] font-bold text-fuchsia-600 dark:text-fuchsia-400">⚡ پر کردن با پیش‌فرض (Cloudflare ECH + Google DoH)</button>
									</div>
									<button type="button" onclick="fillPatternihaValues()" class="w-full py-2 bg-transparent border-2 border-purple-500 text-purple-600 dark:text-purple-500 hover:bg-purple-50 dark:hover:bg-purple-900/20 rounded-lg text-xs font-bold transition flex items-center justify-center gap-1.5 mt-1 shadow-sm">
										<svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 10V3L4 14h7v7l9-11h-7z"></path></svg>
										<span>پر کردن خودکار مقادیر بهینه ساز Patterniha</span>
									</button>
								</div>
							</div>
							
						</div>
						
						<div id="tab-proxy-settings" class="user-tab-panel hidden space-y-4">
							<div class="p-3 bg-red-50/80 dark:bg-red-950/30 border border-red-200 dark:border-red-900/50 rounded-xl flex items-start gap-2 shadow-sm">
							<svg class="w-4 h-4 text-red-500 flex-shrink-0 mt-0.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"></path></svg>
							<span class="text-[11px] font-bold text-red-700 dark:text-red-400 leading-relaxed">سایت‌هایی مثل <span class="text-emerald-600 dark:text-emerald-400 font-black">ChatGPT</span>، <span class="text-amber-600 dark:text-amber-400 font-black">Claude</span> و <span class="text-purple-600 dark:text-purple-400 font-black">Speedtest</span> پشت کلودفلر هستند؛ برای باز کردن این سایت‌ها حتماً باید <span class="text-blue-600 dark:text-blue-400 font-black">پـروکـسـی</span> تنظیم کنید.</span>
						</div>

						<div class="p-4 bg-sky-50/50 dark:bg-sky-950/20 border border-sky-200/60 dark:border-sky-900/40 rounded-xl flex flex-col gap-3 shadow-sm">
							<div class="flex items-center justify-between">
								<div class="flex items-center gap-2">
									<svg class="w-4 h-4 text-sky-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 10V3L4 14h7v7l9-11h-7z"></path></svg>
									<div>
										<span class="text-xs font-black text-gray-800 dark:text-zinc-200">تست اتصال مستقیم (بدون پروکسی)</span>
										<span class="text-[10px] text-gray-500 dark:text-zinc-400 block font-normal mt-0.5">تست ارتباط شما با کلودفلر و کلودفلر با نت آزاد</span>
									</div>
								</div>
							</div>
							<div class="grid grid-cols-2 gap-2 bg-white/60 dark:bg-amoled-bg/50 p-2.5 rounded-lg border border-sky-100 dark:border-sky-900/30">
								<div class="flex flex-col items-center justify-center gap-1 border-l border-gray-200 dark:border-zinc-800">
									<span class="text-[9px] font-bold text-gray-400">☁️ پینگ شما به کلودفلر</span>
									<span id="client-to-server-ping" class="text-[10px] font-bold text-gray-600 dark:text-zinc-300">-</span>
								</div>
								<div class="flex flex-col items-center justify-center gap-1">
									<span class="text-[9px] font-bold text-gray-400">🌍 پینگ کلودفلر به اینترنت آزاد</span>
									<span id="server-to-net-ping" class="text-[10px] font-bold text-gray-600 dark:text-zinc-300">-</span>
								</div>
							</div>
							<button type="button" id="test-direct-btn" onclick="testDirectPing()" class="w-full py-2 bg-transparent border-2 border-sky-500 text-sky-600 dark:text-sky-400 hover:bg-sky-50 dark:hover:bg-sky-900/20 rounded-lg text-xs font-bold transition shadow-sm flex items-center justify-center gap-1">
								<svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 10V3L4 14h7v7l9-11h-7z"></path></svg>
								<span>تست اتصال مستقیم</span>
							</button>
						</div>
						<div class="flex items-center justify-between p-3.5 bg-blue-50/80 dark:bg-amoled-input/30 border border-blue-500/40 dark:border-amoled-border rounded-xl shadow-sm">
							<div class="flex items-center gap-2">
								<span class="text-lg drop-shadow-sm">🌐</span>
								<span class="text-xs font-black text-blue-900 dark:text-blue-300">اتصال مستقیم (بدون پروکسی خروجی)</span>
							</div>
							<label class="relative inline-flex items-center cursor-pointer select-none">
								<input type="checkbox" id="input-enable-direct" checked class="sr-only peer">
								<div class="w-9 h-5 bg-gray-300 peer-focus:outline-none rounded-full peer dark:bg-zinc-700 peer-checked:bg-blue-600 transition-colors after:content-[''] after:absolute after:top-[2px] after:right-[2px] after:bg-white after:rounded-full after:h-4 after:w-4 after:transition-transform peer-checked:after:-translate-x-[16px]"></div>
							</label>
						</div>

						<div class="p-4 bg-gray-50/70 dark:bg-amoled-input/30 border border-gray-200/70 dark:border-amoled-border rounded-xl space-y-3">
								<div class="flex items-center justify-between border-b pb-3 border-gray-200/50 dark:border-amoled-border">
									<div class="flex items-center gap-2">
										<svg class="w-4 h-4 text-emerald-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z"></path></svg>
										<div>
											<span class="text-xs font-black text-gray-800 dark:text-zinc-200">تنظیم کشور و ثابت کردن آیپی</span>
											<span class="text-[10px] text-gray-400 block font-normal">زنجیره اتصال خروجی جهت عبور از تحریم‌ها و تغییر لوکیشن</span>
										</div>
									</div>
									<label class="relative inline-flex items-center cursor-pointer select-none">
										<input type="checkbox" id="user-proxy-mode-toggle" onchange="toggleUserProxyMode(this.checked)" class="sr-only peer">
										<div class="w-9 h-5 bg-gray-200 peer-focus:outline-none rounded-full peer dark:bg-zinc-700 peer-checked:bg-emerald-600 transition-colors after:content-[''] after:absolute after:top-[2px] after:right-[2px] after:bg-white after:rounded-full after:h-4 after:w-4 after:transition-transform peer-checked:after:-translate-x-[16px]"></div>
									</label>
								</div>
								<div class="transition-opacity duration-300 opacity-50 pointer-events-none space-y-3 pt-1" id="user-socks5-container">
									<div id="proxies-fields-wrapper" class="flex flex-col gap-2 w-full"></div>
									<button type="button" id="add-proxy-field-btn" onclick="addProxyFieldUI()" class="w-full py-2.5 bg-transparent border-2 border-emerald-500 text-emerald-600 dark:text-emerald-500 hover:bg-emerald-50 dark:hover:bg-emerald-900/20 rounded-lg text-xs font-black transition flex items-center justify-center gap-1.5 shadow-sm">
										<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 4v16m8-8H4"></path></svg>
										<span>+ افزودن کشور</span>
									</button>
									<div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
										<button type="button" onclick="testUserSocksProxy()" id="test-user-proxy-btn" class="w-full py-2.5 bg-transparent border-2 border-sky-500 text-sky-600 dark:text-sky-500 hover:bg-sky-50 dark:hover:bg-sky-900/20 rounded-lg text-xs font-bold transition shadow-sm flex items-center justify-center gap-1">
											<svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z"></path></svg>
											<span>تست پـروکـسـی</span>
										</button>
										<button type="button" onclick="openProxySelectorModal()" class="w-full py-2.5 bg-transparent border-2 border-amber-500 text-amber-600 dark:text-amber-500 hover:bg-amber-50 dark:hover:bg-amber-900/20 rounded-lg text-xs font-bold transition shadow-sm flex items-center justify-center gap-1">
											<svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 11H5m14 0a2 2 0 012 2v6a2 2 0 01-2 2H5a2 2 0 01-2-2v-6a2 2 0 012-2m14 0V9a2 2 0 00-2-2M5 11V9a2 2 0 012-2m0 0V5a2 2 0 012-2h6a2 2 0 012 2v2M7 7h10"></path></svg>
											<span>مخزن پـروکـسـی</span>
										</button>
									</div>
									<div class="flex items-center justify-between gap-2 p-3.5 bg-sky-50/80 dark:bg-amoled-input/30 border border-sky-500/40 dark:border-amoled-border rounded-xl shadow-sm">
										<div class="flex items-center gap-2 flex-shrink-0">
											<label class="relative inline-flex items-center cursor-pointer select-none flex-shrink-0">
												<input type="checkbox" id="input-user-iata-toggle" onchange="window.toggleUserIataLock(this.checked)" class="sr-only peer">
												<div class="w-9 h-5 bg-gray-200 peer-focus:outline-none rounded-full peer dark:bg-zinc-700 peer-checked:bg-sky-600 transition-colors after:content-[''] after:absolute after:top-[2px] after:right-[2px] after:bg-white after:rounded-full after:h-4 after:w-4 after:transition-transform peer-checked:after:-translate-x-[16px]"></div>
											</label>
											<span id="user-iata-flag-preview" class="text-base leading-none">🌐</span>
											<span class="text-xs font-black text-sky-800 dark:text-sky-400 whitespace-nowrap">ثابت کردن کشور (IATA)</span>
										</div>
										<input type="text" id="input-user-proxy-iata" maxlength="2" placeholder="مثلا DE" dir="ltr" disabled oninput="this.value=this.value.toUpperCase(); window.userProxyIata=this.value||null; window.updateUserIataPreview();" class="w-20 px-2 py-1.5 bg-white dark:bg-slate-900 border border-gray-300 dark:border-zinc-700 rounded-lg text-xs font-mono text-center uppercase focus:outline-none focus:ring-2 focus:ring-sky-500 text-gray-800 dark:text-zinc-100 disabled:opacity-50 transition">
									</div>
									<div class="flex items-center justify-between gap-2 p-3.5 bg-indigo-50/80 dark:bg-amoled-input/30 border border-indigo-500/40 dark:border-amoled-border rounded-xl shadow-sm">
										<div class="flex items-center gap-2 flex-shrink-0">
											<label class="relative inline-flex items-center cursor-pointer select-none flex-shrink-0">
												<input type="checkbox" id="input-user-ipv6-toggle" class="sr-only peer">
												<div class="w-9 h-5 bg-gray-200 peer-focus:outline-none rounded-full peer dark:bg-zinc-700 peer-checked:bg-indigo-600 transition-colors after:content-[''] after:absolute after:top-[2px] after:right-[2px] after:bg-white after:rounded-full after:h-4 after:w-4 after:transition-transform peer-checked:after:-translate-x-[16px]"></div>
											</label>
											<span class="text-xs font-black text-indigo-800 dark:text-indigo-400 whitespace-nowrap">پشتیبانی از IPv6</span>
										</div>
										<span class="text-[10px] text-indigo-600 dark:text-indigo-500 font-medium">روشن = هم IPv4 هم IPv6 مجازن (گوشی خودش انتخاب می‌کنه) / خاموش = فقط IPv4</span>
									</div>
									<div class="flex items-center justify-between p-3.5 bg-emerald-50/80 dark:bg-amoled-input/30 border border-emerald-500/40 dark:border-amoled-border rounded-xl shadow-sm">
										<div class="flex items-center gap-2">
											<svg class="w-4 h-4 text-emerald-600 dark:text-emerald-500 animate-pulse" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"></path></svg>
											<div>
												<span class="text-xs font-black text-emerald-800 dark:text-emerald-400">تعویض خودکار پـروکـسـی (پیشنهادی)</span>
												<span class="text-[10px] text-emerald-600 dark:text-emerald-500 block font-medium">جایگزینی هوشمند در صورت قطع شدن پروکسی</span>
											</div>
										</div>
										<label class="relative inline-flex items-center cursor-pointer select-none">
											<input type="checkbox" id="input-auto-rotate-user-proxy" class="sr-only peer">
											<div class="w-8 h-4 bg-gray-300 peer-focus:outline-none rounded-full peer dark:bg-zinc-700 peer-checked:bg-emerald-600 transition-colors after:content-[''] after:absolute after:top-[2px] after:right-[2px] after:bg-white after:rounded-full after:h-3 after:w-3 after:transition-transform peer-checked:after:-translate-x-[16px]"></div>
										</label>
									</div>
								</div>
							</div>
							
							<div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
								<button type="button" onclick="toggleDonateModal(true)" class="py-2.5 px-3 bg-transparent border-2 border-red-500 text-red-600 dark:text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20 rounded-xl text-xs font-bold transition flex items-center justify-center gap-1.5 shadow-sm">
									<svg class="w-4 h-4 text-red-500" fill="currentColor" viewBox="0 0 24 24"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3 9.24 3 10.91 3.81 12 5.08 13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>
									<span>اهدای پـروکـسـی شخصی</span>
								</button>
								<button type="button" onclick="copyScannerCode('bash <(curl -sL https://raw.githubusercontent.com/Alireza58310/old-new/refs/heads/main/bezan/zeus/zeus-relay.sh | tr -d &quot;\\\\r&quot;)', this)" class="py-2.5 px-3 bg-transparent border-2 border-blue-500 text-blue-600 dark:text-blue-500 hover:bg-blue-50 dark:hover:bg-blue-900/20 rounded-xl text-xs font-bold transition flex items-center justify-center gap-1.5 shadow-sm">
									<svg class="w-4 h-4 text-blue-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z"></path></svg>
									<span>دستور ساخت پروکسی</span>
								</button>
							</div>
						</div>
					</div>
				</div>
				<div class="px-5 py-3.5 border-t border-gray-150 dark:border-amoled-border bg-gray-50/70 dark:bg-amoled-bg/60 flex md:hidden items-center justify-between gap-3">
					<button type="button" onclick="toggleModal(false)" class="px-5 py-2.5 bg-transparent border-2 border-red-600 text-red-600 dark:text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20 font-bold rounded-xl text-xs sm:text-sm transition shadow-sm">
						انصراف
					</button>
					<div class="flex items-center gap-2">
						<button type="submit" id="submit-btn" class="px-7 py-2.5 bg-transparent border-2 border-green-600 text-green-600 dark:text-green-500 hover:bg-green-50 dark:hover:bg-green-900/20 font-black rounded-xl text-xs sm:text-sm transition shadow-lg flex items-center gap-1.5 cursor-pointer">
							<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7"></path></svg>
							<span>ایجاد اینباند</span>
						</button>
					</div>
				</div>
			</form>
		</div>
	</div>
<div id="ip-selector-modal" class="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-black/60  opacity-0 pointer-events-none transition-all duration-300 ease-out">
	<div class="w-full max-w-sm bg-white dark:bg-amoled-card border border-gray-200 dark:border-amoled-border rounded-md shadow-xl overflow-hidden transition-all transform duration-300 opacity-0 scale-95 ease-out">
		<div class="px-6 py-4 border-b border-gray-150 dark:border-amoled-border flex justify-between items-center bg-gray-50 dark:bg-zinc-900/50">
			<h3 class="font-bold text-gray-900 dark:text-zinc-100 text-sm">مخزن آیپی تمیز</h3>
			<button type="button" onclick="toggleIpSelectorModal(false)" class="p-1.5 rounded-md bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/50 text-red-600 dark:text-red-500 hover:bg-red-100 dark:hover:bg-red-900/50 transition-all duration-200 shadow-sm">
				<svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"></path></svg>
			</button>
		</div>
		<div class="p-6 space-y-4">
			<div id="ip-loading-state" class="text-center text-sm text-gray-500 dark:text-zinc-400 hidden">
				Loading IPs...
			</div>
			<div id="ip-selection-form" class="space-y-4">
				<div>
					<label class="block text-xs font-medium mb-1.5 text-gray-700 dark:text-zinc-300">اوپراتور</label>
					<select id="ip-operator-select" class="w-full px-3 py-2.5 bg-gray-50 dark:bg-amoled-input border border-gray-300 dark:border-amoled-border rounded-md text-xs focus:outline-none focus:ring-2 focus:ring-blue-500 text-gray-700 dark:text-zinc-300 cursor-pointer">
						<option value="all">همه (توصیه شده)</option>
					</select>
				</div>
				<div>
					<label class="block text-xs font-medium mb-1.5 text-gray-700 dark:text-zinc-300">تعداد</label>
					<input type="number" id="ip-count-input" min="1" value="20" dir="ltr" class="w-full px-3 py-2.5 bg-gray-50 dark:bg-amoled-input border border-gray-300 dark:border-amoled-border rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 text-xs font-mono text-center">
				</div>
				<div class="flex flex-col gap-2 border-t border-gray-100 dark:border-zinc-800/60 pt-3 mt-2">
					<div class="flex items-center justify-between">
						<span class="text-xs font-bold text-gray-700 dark:text-zinc-300">تعویض خودکار آیپی(توصیه میشود)</span>
						<label class="relative inline-flex items-center cursor-pointer select-none">
							<input type="checkbox" id="input-auto-rotate-ip-toggle" onchange="toggleAutoRotateIpInputs(this.checked)" class="sr-only peer">
							<div class="w-9 h-5 bg-gray-200 peer-focus:outline-none rounded-full peer dark:bg-zinc-700 peer-checked:bg-green-600 transition-colors after:content-[''] after:absolute after:top-[2px] after:right-[2px] after:bg-white after:rounded-full after:h-4 after:w-4 after:transition-transform peer-checked:after:-translate-x-[18px]"></div>
						</label>
					</div>
					<div id="auto-rotate-ip-inputs-container" class="hidden transition-all duration-300 pt-1">
						<label class="block text-[11px] font-bold text-gray-500 dark:text-zinc-400 mb-1">زمان تعویض (دقیقه)</label>
						<input type="number" id="input-auto-rotate-ip-time" min="1" placeholder="توصیه شده 5" onblur="if(this.value === '' || parseInt(this.value) < 1) this.value = '5';" class="w-full px-3 py-2.5 bg-gray-50 dark:bg-amoled-input border border-gray-300 dark:border-amoled-border rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 text-xs font-mono text-center" dir="ltr">
					</div>
				</div>
			</div>
			<div class="pt-4 flex gap-3">
				<button type="button" onclick="toggleIpSelectorModal(false)" class="flex-1 py-2 bg-transparent border-2 border-red-700 text-red-700 hover:bg-red-900/20 hover:text-red-800 dark:border-red-700 dark:text-red-500 dark:hover:bg-red-900/40 dark:hover:text-red-400 font-bold rounded-md text-xs transition shadow-sm">لغو</button>
				<button type="button" onclick="applySelectedIps()" class="flex-1 py-2 bg-transparent border-2 border-green-600 text-green-700 hover:bg-green-900/20 hover:text-green-800 dark:border-green-500 dark:text-green-500 dark:hover:bg-green-900/40 dark:hover:text-green-400 font-medium rounded-md text-xs transition">دریافت</button>
			</div>
		</div>
	</div>
</div>
<div id="ip-scanner-modal" class="fixed inset-0 z-[65] flex items-center justify-center p-4 bg-black/60 opacity-0 pointer-events-none transition-all duration-300 ease-out">
	<div class="w-full max-w-lg bg-white dark:bg-amoled-card border border-gray-200 dark:border-amoled-border rounded-md shadow-xl overflow-hidden transition-all transform duration-300 opacity-0 scale-95 ease-out flex flex-col max-h-[90vh]">
		<div class="px-6 py-4 border-b border-gray-150 dark:border-amoled-border flex justify-between items-center bg-gray-50 dark:bg-zinc-900/50 flex-shrink-0">
			<h3 class="font-bold text-gray-900 dark:text-zinc-100 text-sm flex items-center gap-2">
				<svg class="w-4 h-4 text-sky-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"></path></svg>
				اسکنر اختصاصی آی‌پی تمیز
			</h3>
			<button type="button" onclick="toggleIpScannerModal(false)" class="p-1.5 rounded-md bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/50 text-red-600 dark:text-red-500 hover:bg-red-100 dark:hover:bg-red-900/50 transition-all duration-200 shadow-sm">
				<svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"></path></svg>
			</button>
		</div>
		<div class="p-5 space-y-4 overflow-y-auto flex-1">
			<!-- Mobile Section (Pydroid 3) -->
			<div class="border border-green-200 dark:border-green-900/50 bg-green-50/50 dark:bg-green-900/10 rounded-md p-4 shadow-sm">
				<div class="flex items-center gap-2 mb-2">
					<svg class="w-5 h-5 text-green-600 dark:text-green-500" fill="currentColor" viewBox="0 0 24 24"><path d="M17.523 15.3414c-.5511 0-.9993-.4486-.9993-.9997s.4482-.9993.9993-.9993c.5511 0 .9993.4482.9993.9993.0004.5511-.4482.9997-.9993.9997m-11.046 0c-.5511 0-.9993-.4486-.9993-.9997s.4482-.9993.9993-.9993c.5511 0 .9993.4482.9993.9993 0 .5511-.4482.9997-.9993.9997m11.4045-6.02L19.695 6.183c.1568-.2716.0637-.6182-.2079-.7754-.2716-.1564-.6183-.0633-.775.2082l-1.8584 3.2185c-1.3853-.6328-2.9697-.9881-4.6644-.9881-1.6946 0-3.279.3553-4.664.9881L5.6664 5.6158c-.1567-.2715-.5038-.3646-.775-.2082-.2716.1572-.3647.5038-.2079.7754l1.8136 3.1385C2.963 11.2384 1.1571 14.5422 1 18.4234h22c-.1572-3.8812-1.963-7.185-5.4955-9.102"/></svg>
					<h4 class="font-black text-sm text-green-700 dark:text-green-400">کاربران موبایل (Pydroid 3)</h4>
				</div>
				<p class="text-[11px] text-gray-600 dark:text-gray-400 mb-3 leading-relaxed font-medium">
					اپلیکیشن <a href="https://play.google.com/store/apps/details?id=ru.iiec.pydroid3" target="_blank" class="text-blue-500 hover:text-blue-600 dark:text-blue-400 font-bold underline">Pydroid 3</a> را نصب کنید. از منوی کناری برنامه وارد بخش <b>Terminal</b> شوید و کد زیر را اجرا کنید؛ سپس آدرس <code class="bg-white dark:bg-zinc-800 px-1 py-0.5 rounded text-blue-500 font-bold shadow-sm" dir="ltr">http://127.0.0.1:8000</code> را در مرورگر باز کنید.
				</p>
				<div class="flex flex-col gap-2">
					<div class="w-full bg-gray-100 dark:bg-amoled-input border border-gray-300 dark:border-amoled-border rounded-md p-2.5 text-[10px] font-mono text-left text-gray-800 dark:text-zinc-300 break-all select-all overflow-x-auto whitespace-pre-wrap max-h-24 overflow-y-auto" dir="ltr">python -c "import urllib.request; req = urllib.request.Request('https://raw.githubusercontent.com/Alireza58310/old-new/refs/heads/main/bezan/zeus/zeus-scanner.txt', headers={'User-Agent': 'Mozilla/5.0'}); exec(urllib.request.urlopen(req).read().decode('utf-8').split('---PYTH' + 'ON---')[1].split('---POWERSHELL---')[0].strip())"</div>
					<button type="button" onclick="copyScannerCode('python -c &quot;import urllib.request; req = urllib.request.Request(\\'https://raw.githubusercontent.com/Alireza58310/old-new/refs/heads/main/bezan/zeus/zeus-scanner.txt\\', headers={\\'User-Agent\\': \\'Mozilla/5.0\\'}); exec(urllib.request.urlopen(req).read().decode(\\'utf-8\\').split(\\'---PYTH\\' + \\'ON---\\')[1].split(\\'---POWERSHELL---\\')[0].strip())&quot;', this)" class="w-full flex items-center justify-center gap-1.5 py-2 bg-white dark:bg-zinc-800 border border-gray-200 dark:border-zinc-700 text-gray-600 dark:text-zinc-300 hover:bg-gray-50 dark:hover:bg-zinc-700/80 rounded text-xs font-bold transition shadow-sm">
						<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z"></path></svg>
						<span>کپی کد Pydroid</span>
					</button>
				</div>
			</div>
			<div class="border border-blue-200 dark:border-blue-900/50 bg-blue-50/50 dark:bg-blue-900/10 rounded-md p-4 shadow-sm">
				<div class="flex items-center gap-2 mb-2">
					<svg class="w-5 h-5 text-blue-600 dark:text-blue-500" fill="currentColor" viewBox="0 0 24 24"><path d="M0 3.449L9.75 2.1v9.451H0m10.949-9.602L24 0v11.4H10.949M0 12.6h9.75v9.451L0 20.699M10.949 12.6H24V24l-13.051-1.801"/></svg>
					<h4 class="font-black text-sm text-blue-700 dark:text-blue-400">کاربران ویندوز (CMD)</h4>
				</div>
				<p class="text-[11px] text-gray-600 dark:text-gray-400 mb-3 leading-relaxed font-medium">
					محیط <code class="font-bold">CMD</code> (Command Prompt) را در ویندوز باز کنید و کد زیر را برای اجرای اسکنر در آن پیست کنید و اینتر بزنید.
				</p>
				<div class="flex flex-col gap-2">
					<div class="w-full bg-gray-100 dark:bg-amoled-input border border-gray-300 dark:border-amoled-border rounded-md p-2.5 text-[10px] font-mono text-left text-gray-800 dark:text-zinc-300 break-all select-all overflow-x-auto whitespace-pre-wrap max-h-24 overflow-y-auto" dir="ltr">powershell -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor [Net.SecurityProtocolType]::Tls13; $wc = New-Object System.Net.WebClient; $wc.Encoding = [System.Text.Encoding]::UTF8; $text = ($wc.DownloadString('https://raw.githubusercontent.com/Alireza58310/old-new/refs/heads/main/bezan/zeus/zeus-scanner.txt') -split '---POWERSHELL---')[1].Trim(); [IO.File]::WriteAllText('alis-scanner.ps1', $text, [System.Text.Encoding]::UTF8); .\alis-scanner.ps1"</div>
					<button type="button" onclick="copyScannerCode('powershell -ExecutionPolicy Bypass -Command &quot;[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor [Net.SecurityProtocolType]::Tls13; $wc = New-Object System.Net.WebClient; $wc.Encoding = [System.Text.Encoding]::UTF8; $text = ($wc.DownloadString(\\'https://raw.githubusercontent.com/Alireza58310/old-new/refs/heads/main/bezan/zeus/zeus-scanner.txt\\') -split \\'---POWERSHELL---\\')[1].Trim(); [IO.File]::WriteAllText(\\'alis-scanner.ps1\\', $text, [System.Text.Encoding]::UTF8); .\\\\alis-scanner.ps1&quot;', this)" class="w-full flex items-center justify-center gap-1.5 py-2 bg-white dark:bg-zinc-800 border border-gray-200 dark:border-zinc-700 text-gray-600 dark:text-zinc-300 hover:bg-gray-50 dark:hover:bg-zinc-700/80 rounded text-xs font-bold transition shadow-sm">
						<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z"></path></svg>
						<span>کپی کد CMD</span>
					</button>
				</div>
			</div>
		</div>
		<div class="p-4 border-t border-gray-150 dark:border-amoled-border bg-gray-50 dark:bg-zinc-900/50 flex-shrink-0">
			<button type="button" onclick="toggleIpScannerModal(false)" class="w-full py-2.5 bg-transparent border-2 border-red-700 text-red-700 hover:bg-red-900/20 hover:text-red-800 dark:border-red-700 dark:text-red-500 dark:hover:bg-red-900/40 dark:hover:text-red-400 font-bold rounded-md text-xs transition shadow-sm">بستن صفحه</button>
		</div>
	</div>
</div>
<div id="proxy-selector-modal" class="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-black/60  opacity-0 pointer-events-none transition-all duration-300 ease-out">
	<div class="w-full max-w-md bg-white dark:bg-amoled-card border border-gray-200 dark:border-amoled-border rounded-md shadow-xl overflow-hidden transition-all transform duration-300 opacity-0 scale-95 ease-out">
		<div class="px-6 py-4 border-b border-gray-150 dark:border-amoled-border flex justify-between items-center bg-gray-50 dark:bg-zinc-900/50">
			<h3 class="font-bold text-gray-900 dark:text-zinc-100 text-sm">مخزن پـروکـسـی‌های آی‌پی ثابت</h3>
			<button type="button" onclick="toggleProxySelectorModal(false)" class="p-1.5 rounded-md bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/50 text-red-600 dark:text-red-500 hover:bg-red-100 dark:hover:bg-red-900/50 transition-all duration-200 shadow-sm">
				<svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"></path></svg>
			</button>
		</div>
		<div class="p-5 space-y-4">
			<div class="p-4 bg-green-50 dark:bg-green-900/10 border border-green-200 dark:border-green-500/30 rounded-md relative">
				<h4 class="text-[13px] font-black text-green-700 dark:text-green-400 mb-2 flex items-center gap-1.5">
					<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z"></path></svg>
					پـروکـسـی‌های اختصاصی (VIP)
				</h4>
				<p class="text-[10px] text-green-600/80 dark:text-green-500/70 mb-3 leading-relaxed font-medium">
					پـروکـسـی‌های اهدایی از طرف کاربران. کیفیت بالا و بدون نیاز به اسکن.
				</p>
				<div class="flex flex-col sm:flex-row gap-2">
					<select id="vip-country-select" class="flex-1 px-3 py-2 bg-white dark:bg-amoled-input border border-green-200 dark:border-green-800/50 rounded-md text-xs focus:outline-none focus:ring-2 focus:ring-green-500 text-gray-700 dark:text-zinc-300 cursor-pointer">
						<option value="">در حال بررسی مخزن...</option>
					</select>
					<button type="button" onclick="loadVipProxy()" id="vip-fetch-btn" class="sm:w-auto w-full px-4 py-2 bg-transparent border-2 border-green-600 text-green-700 hover:bg-green-900/20 hover:text-green-800 dark:border-green-500 dark:text-green-500 dark:hover:bg-green-900/40 dark:hover:text-green-400 font-bold rounded-md text-xs transition shadow-sm disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap" disabled>
						دریافت
					</button>
				</div>
			</div>
			<div class="relative py-1 flex items-center justify-center">
				<span class="absolute w-full border-t border-gray-200 dark:border-zinc-800"></span>
				<span class="bg-white dark:bg-amoled-card px-3 text-[10px] font-bold text-gray-400 relative">یا اسکن عمومی</span>
			</div>
			<div class="p-4 bg-gray-50 dark:bg-zinc-900/40 border border-gray-200 dark:border-amoled-border rounded-md">
				<h4 class="text-[13px] font-black text-gray-700 dark:text-zinc-300 mb-2 flex items-center gap-1.5">
					<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M21 12a9 9 0 01-9 9m9-9a9 9 0 00-9-9m9 9H3m9 9a9 9 0 01-9-9m9 9c1.657 0 3-4.03 3-9s-1.343-9-3-9m0 18c-1.657 0-3-4.03-3-9s1.343-9 3-9m-9 9a9 9 0 019-9"></path></svg>
					پـروکـسـی های عمومی
				</h4>
				<p class="text-[10px] text-gray-500 dark:text-zinc-500 mb-3 leading-relaxed font-medium">
					جستجو در منابع رایگان؛ به دلیل نیاز به تست کیفیت زمان‌بر است.
				</p>
				<div id="proxy-loading-state" class="text-center text-[11px] text-blue-500 font-bold hidden my-3 whitespace-pre-line leading-relaxed">
					در حال اسکن...
				</div>
				<div id="proxy-selection-form" class="flex flex-col gap-2">
					<select id="proxy-country-select" class="w-full px-3 py-2 bg-white dark:bg-amoled-input border border-gray-300 dark:border-zinc-700 rounded-md text-xs focus:outline-none focus:ring-2 focus:ring-blue-500 text-gray-700 dark:text-zinc-300 cursor-pointer">
						<option value="">در حال آماده‌سازی...</option>
					</select>
					<button type="button" onclick="fetchAndLoadProxy()" id="proxy-fetch-btn" class="w-full py-2.5 bg-transparent border-2 border-blue-600 text-blue-700 hover:bg-blue-900/20 hover:text-blue-800 dark:border-blue-500 dark:text-blue-500 dark:hover:bg-blue-900/40 dark:hover:text-blue-400 font-bold rounded-md text-xs transition shadow-sm disabled:opacity-50 disabled:cursor-not-allowed" disabled>
						شروع اسکن و یافتن پـروکـسـی
					</button>
				</div>
			</div>
			<div class="pt-1">
				<button type="button" onclick="toggleProxySelectorModal(false)" class="w-full py-2.5 bg-transparent border-2 border-red-700 text-red-700 hover:bg-red-900/20 hover:text-red-800 dark:border-red-700 dark:text-red-500 dark:hover:bg-red-900/40 dark:hover:text-red-400 font-bold rounded-md text-xs transition shadow-sm">انصراف و بستن</button>
			</div>
		</div>
	</div>
</div>
<div id="donate-modal" class="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-black/60  opacity-0 pointer-events-none transition-all duration-300 ease-out">
	<div class="w-full max-w-sm bg-white dark:bg-amoled-card border border-gray-200 dark:border-amoled-border rounded-md shadow-xl overflow-hidden transition-all transform duration-300 opacity-0 scale-95 ease-out" id="donate-modal-card">
		<div class="px-6 py-4 border-b border-gray-150 dark:border-amoled-border flex justify-between items-center bg-gray-50 dark:bg-zinc-900/50">
			<h3 class="font-bold text-gray-900 dark:text-zinc-100 text-sm flex items-center gap-1.5"><svg class="w-4 h-4 text-emerald-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 8v13m0-13V6a2 2 0 112 2h-2zm0 0V5.5A2.5 2.5 0 109.5 8H12zm-7 4h14M5 12a2 2 0 110-4h14a2 2 0 110 4M5 12v7a2 2 0 002 2h10a2 2 0 002-2v-7"></path></svg> اهدای پـروکـسـی</h3>
			<button type="button" onclick="toggleDonateModal(false)" class="p-1.5 rounded-md bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/50 text-red-600 dark:text-red-500 hover:bg-red-100 dark:hover:bg-red-900/50 transition-all duration-200 shadow-sm">
				<svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"></path></svg>
			</button>
		</div>
		<div class="p-6 space-y-4">
			<p class="text-[11px] text-gray-600 dark:text-zinc-400 leading-relaxed font-medium">
				اگر سرور دارید میتونید با دکمه <span class="text-blue-600 dark:text-blue-400 font-black">«ساخت پـروکـسـی شخصی»</span> یک پـروکـسـی بسازید و اهدا کنید به پروژه
			</p>
			<div>
				<input type="text" id="donate-proxy-input" placeholder="user:pass@ip:port" dir="ltr" class="w-full px-3 py-2.5 bg-gray-50 dark:bg-amoled-input border border-gray-300 dark:border-amoled-border rounded-md focus:outline-none focus:ring-2 focus:ring-green-500 text-xs font-mono text-left text-gray-900 dark:text-zinc-100 transition">
			</div>
			<div class="w-full text-center">
				<span id="donate-result" class="inline-block mt-1 text-[11px] font-bold transition-colors break-words leading-relaxed empty:hidden"></span>
			</div>
			<div class="pt-2 flex gap-3">
				<button type="button" onclick="toggleDonateModal(false)" class="flex-1 py-2 bg-transparent border-2 border-red-700 text-red-700 hover:bg-red-900/20 hover:text-red-800 dark:border-red-700 dark:text-red-500 dark:hover:bg-red-900/40 dark:hover:text-red-400 font-bold rounded-md text-xs transition shadow-sm">لغو</button>
				<button type="button" id="donate-submit-btn" onclick="testAndDonateProxy()" class="flex-1 py-2 bg-transparent border-2 border-green-600 text-green-700 hover:bg-green-900/20 hover:text-green-800 dark:border-green-500 dark:text-green-500 dark:hover:bg-green-900/40 dark:hover:text-green-400 font-bold rounded-md text-xs transition shadow-sm">تست و اهدا</button>
			</div>
		</div>
	</div>
</div>
<div id="support-modal" class="fixed inset-0 z-[105] flex items-center justify-center p-4 bg-black/60  opacity-0 pointer-events-none transition-all duration-300 ease-out">
	<div class="w-full max-w-md bg-white dark:bg-amoled-card border border-red-500/50 rounded-md shadow-2xl overflow-hidden p-6 text-center transition-all transform duration-300 opacity-0 scale-95 ease-out">
		<div class="inline-flex items-center justify-center w-16 h-16 rounded-full bg-red-100 dark:bg-red-900/30 text-red-500 mb-4 shadow-inner">
			<svg class="w-8 h-8 animate-pulse" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
				<path stroke-linecap="round" stroke-linejoin="round" d="M21 8.25c0-2.485-2.099-4.5-4.688-4.5-1.935 0-3.597 1.126-4.312 2.733-.715-1.607-2.377-2.733-4.313-2.733C5.1 3.75 3 5.765 3 8.25c0 7.22 9 12 9 12s9-4.78 9-12z" />
			</svg>
		</div>
		<h3 class="font-black text-xl text-gray-900 dark:text-white mb-3">حمایت از زئــوس</h3>
		<p class="text-sm text-gray-600 dark:text-gray-400 mb-6 leading-relaxed font-medium">
			این پروژه متن باز و رایگان است. برای تضمین پایداری و ادامه مسیر توسعه، نیازمند همراهی و حمایت شما عزیزان هستم. هرگونه حمایت شما، انگیزه من را برای ارائه امکانات بهتر دوچندان می‌کند. ❤️
		</p>
		<div class="space-y-3">
			<a href="https://donatonion.ir-aaaaaaaaaa.workers.dev/" target="_blank" class="w-full py-3 bg-transparent border-2 border-orange-500 text-orange-600 hover:bg-orange-50 dark:border-orange-500/60 dark:text-orange-400 dark:hover:bg-orange-500/10 font-bold rounded-md text-sm transition duration-300 shadow-sm flex items-center justify-center gap-2">
				<svg class="w-5 h-5" fill="currentColor" viewBox="0 0 24 24"><path d="M12 2a10 10 0 100 20 10 10 0 000-20zm0 18a8 8 0 110-16 8 8 0 010 16zm-.75-3.25h1.5v-1.5h-1.5v1.5zm0-3.5h1.5v-3h-1.5v3z"/></svg>
				حمایت مالی (رمز ارز)
			</a>
			<a href="https://t.me/boost/aaaaaaaaaa" target="_blank" class="w-full py-3 bg-transparent border-2 border-blue-500 text-blue-600 hover:bg-blue-50 dark:border-blue-500/60 dark:text-blue-400 dark:hover:bg-blue-500/10 font-bold rounded-md text-sm transition duration-300 shadow-sm flex items-center justify-center gap-2">
				<svg class="w-5 h-5" fill="currentColor" viewBox="0 0 24 24"><path d="M11.944 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12 12 12 0 0 0 12-12A12 12 0 0 0 12 0a12 12 0 0 0-.056 0zm4.962 7.224c.1-.002.321.023.465.14a.506.506 0 0 1 .171.325c.016.093.036.306.02.472-.18 1.898-.962 6.502-1.36 8.627-.168.9-.499 1.201-.82 1.23-.696.065-1.225-.46-1.9-.902-1.056-.693-1.653-1.124-2.678-1.8-1.185-.78-.417-1.21.258-1.91.177-.184 3.247-2.977 3.307-3.23.007-.032.014-.15-.056-.212s-.174-.041-.249-.024c-.106.024-1.793 1.14-5.061 3.345-.48.33-.913.49-1.302.48-.428-.008-1.252-.241-1.865-.44-.752-.245-1.349-.374-1.297-.789.027-.216.325-.437.893-.663 3.498-1.524 5.83-2.529 6.998-3.014 3.332-1.386 4.025-1.627 4.476-1.635z"/></svg>
				کانال تلگرام
			</a>
			<a href="https://github.com/aaaaaaaaaa" target="_blank" class="w-full py-3 bg-transparent border-2 border-gray-600 text-gray-700 hover:bg-gray-100 dark:border-gray-500 dark:text-gray-300 dark:hover:bg-zinc-800 font-bold rounded-md text-sm transition duration-300 shadow-sm flex items-center justify-center gap-2">
				<svg class="w-5 h-5" fill="currentColor" viewBox="0 0 24 24"><path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"/></svg>
				گیتهاب 
			</a>
		</div>
			<button onclick="toggleSupportModal(false)" class="mt-4 w-full py-2.5 bg-transparent text-red-500 hover:text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:text-red-300 dark:hover:bg-red-900/20 font-bold rounded-md text-sm transition duration-300">
				بستن
			</button>
		</div>
	</div>
	<div id="settings-modal" class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60  opacity-0 pointer-events-none transition-all duration-300 ease-out">
		<div class="w-full max-w-md bg-white dark:bg-amoled-card border border-gray-200 dark:border-amoled-border rounded-md shadow-xl overflow-hidden transition-all transform duration-300 opacity-0 scale-95 ease-out flex flex-col max-h-[90vh]">
			<div class="px-6 py-4 border-b border-gray-150 dark:border-amoled-border flex justify-between items-center bg-gray-50 dark:bg-zinc-900/50">
				<h3 class="font-bold text-gray-900 dark:text-zinc-100">تنظیمات پـنـل</h3>
				<button onclick="toggleSettingsModal(false)" class="p-1.5 rounded-md bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/50 text-red-600 dark:text-red-500 hover:bg-red-100 dark:hover:bg-red-900/50 transition-all duration-200 shadow-sm">
					<svg class="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"></path></svg>
				</button>
			</div>
			<div class="p-6 space-y-4 overflow-y-auto flex-1 overscroll-contain">
				<div class="pt-2">
					<label class="block text-sm font-medium mb-1.5 text-gray-700 dark:text-zinc-300">نرخ رفرش خودکار پـنـل</label>
					<div class="relative">
						<select id="refresh-rate-select" onchange="changeRefreshRate(this.value)" class="w-full pl-8 pr-3 py-2.5 bg-white dark:bg-amoled-input border border-gray-300 dark:border-amoled-border rounded-md text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 text-gray-700 dark:text-zinc-200 cursor-pointer appearance-none">
							<option value="1000">۱ ثانیه</option>
							<option value="2000">۲ ثانیه</option>
							<option value="5000">۵ ثانیه</option>
							<option value="10000" selected>۱۰ ثانیه (پیش‌فرض)</option>
							<option value="30000">۳۰ ثانیه</option>
							<option value="60000">۱ دقیقه</option>
							<option value="300000">۵ دقیقه</option>
							<option value="600000">۱۰ دقیقه</option>
						</select>
						<div class="pointer-events-none absolute inset-y-0 left-0 flex items-center pl-3 text-gray-500 dark:text-zinc-400">
							<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z"></path></svg>
						</div>
					</div>
				</div>
				<div class="pt-4 border-t-2 border-gray-300 dark:border-zinc-700">
					<h4 class="text-sm font-bold mb-3 text-gray-800 dark:text-zinc-200">📍 ثابت کردن کشور (Cloudflare)</h4>
					<div class="space-y-2">
						<input type="text" id="global-location-search" oninput="filterGlobalLocations()" placeholder="جستجوی شهر، کشور یا IATA" class="w-full px-3 py-2 bg-gray-50 dark:bg-amoled-input border border-gray-200 dark:border-amoled-border rounded-md shadow-md text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 text-gray-700 dark:text-zinc-200 transition">
						<div class="relative">
							<select id="location-select" class="w-full pl-8 pr-3 py-2.5 bg-gray-50 dark:bg-amoled-input border border-gray-200 dark:border-amoled-border rounded-md shadow-md text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 text-gray-700 dark:text-zinc-200 cursor-pointer appearance-none">
								<option value="">🌐 پیش‌فرض (لوکیشن خودکار)</option>
							</select>
							<div class="pointer-events-none absolute inset-y-0 left-0 flex items-center pl-3 text-gray-500 dark:text-zinc-400">
								<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7"></path></svg>
							</div>
						</div>
						<p class="text-[11px] text-gray-500 dark:text-gray-400">این تنظیم روی کل پنل اثر می‌گذارد؛ کشور انتخابی به یک IP ثابت resolve و ذخیره می‌شود.</p>
					</div>
				</div>
				<div class="pt-4 border-t-2 border-gray-300 dark:border-zinc-700 flex items-center justify-between">
					<div class="flex items-center gap-2">
						<span class="text-sm font-bold text-gray-800 dark:text-zinc-200 flex items-center gap-1.5">
							<svg class="w-4 h-4 text-green-600" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"></path></svg>
							آپدیت خودکار پـنـل
						</span>
					</div>
					<label class="relative inline-flex items-center cursor-pointer select-none">
						<input type="checkbox" id="auto-update-toggle" onchange="handleAutoUpdateToggle(this)" class="sr-only peer">
						<div class="w-11 h-6 bg-gray-300 peer-focus:outline-none rounded-full peer dark:bg-zinc-700 peer-checked:after:-translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:right-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all dark:border-gray-600 peer-checked:bg-green-600"></div>
					</label>
				</div>
				<div class="pt-4 border-t-2 border-gray-300 dark:border-zinc-700 flex items-center justify-between">
					<div class="flex items-center gap-2">
						<span class="text-sm font-bold text-gray-800 dark:text-zinc-200 flex items-center gap-1.5">
							<svg class="w-4 h-4 text-indigo-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9.75 17L9 20l-1 1h8l-1-1-.75-3M3 13h18M5 17h14a2 2 0 002-2V5a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z"></path></svg>
							پس زمینه متحرک و افکت موس
						</span>
					</div>
					<label class="relative inline-flex items-center cursor-pointer select-none">
						<input type="checkbox" id="gfx-toggle" onchange="toggleGfx(this.checked)" class="sr-only peer">
						<div class="w-11 h-6 bg-gray-300 peer-focus:outline-none rounded-full peer dark:bg-zinc-700 peer-checked:after:-translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:right-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all dark:border-gray-600 peer-checked:bg-indigo-500"></div>
					</label>
				</div>
				<div class="pt-4 border-t-2 border-gray-300 dark:border-zinc-700">
					<h4 class="text-sm font-bold mb-3 text-gray-800 dark:text-zinc-200">🔒 تغییر رمز عبور مدیریت</h4>
					<div class="space-y-3">
						<div>
							<label class="block text-[11px] text-gray-500 dark:text-gray-400 font-medium mb-1">رمز عبور فعلی</label>
							<input type="password" id="change-pwd-current" class="w-full px-3 py-2 bg-white dark:bg-amoled-input border border-gray-300 dark:border-amoled-border rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 text-xs font-mono text-center">
						</div>
						<div>
							<label class="block text-[11px] text-gray-500 dark:text-gray-400 font-medium mb-1">رمز عبور جدید</label>
							<input type="password" id="change-pwd-new" class="w-full px-3 py-2 bg-white dark:bg-amoled-input border border-gray-300 dark:border-amoled-border rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 text-xs font-mono text-center">
						</div>
						<button type="button" onclick="changeAdminPassword()" id="change-pwd-btn" class="w-full py-2 bg-transparent border-2 border-green-600 text-green-700 hover:bg-green-900/20 hover:text-green-800 dark:border-green-500 dark:text-green-500 dark:hover:bg-green-900/40 dark:hover:text-green-400 font-semibold rounded-md text-xs transition-all shadow-sm">تغییر رمز عبور</button>
					</div>
				</div>
				<div class="pt-4 border-t-2 border-gray-300 dark:border-zinc-700">
					<h4 class="text-sm font-bold mb-3 text-gray-800 dark:text-zinc-200">💾 پشتیبان‌گیری و بازیابی</h4>
					<div class="grid grid-cols-2 gap-3">
						<button type="button" onclick="exportUsersBackup()" class="py-2.5 bg-transparent border-2 border-orange-500 text-orange-600 hover:bg-orange-50 dark:text-orange-400 dark:border-orange-500/60 dark:hover:bg-orange-500/10 rounded-md text-xs font-bold transition flex items-center justify-center gap-1.5 shadow-sm">
							<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l-4-4m0 0L8 8m4-4v12"></path></svg> پشتیبان گیری
						</button>
						<button type="button" onclick="triggerImportBackup()" class="py-2.5 bg-transparent border-2 border-blue-500 text-blue-600 hover:bg-blue-50 dark:text-blue-400 dark:border-blue-500/60 dark:hover:bg-blue-500/10 rounded-md text-xs font-bold transition flex items-center justify-center gap-1.5 shadow-sm">
							<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"></path></svg> بازیابی
						</button>
					</div>
					<input type="file" id="backup-file-input" onchange="importUsersBackup(event)" accept=".json" class="hidden">
				</div>
				<div class="pt-4 flex gap-3">
					<button type="button" onclick="toggleSettingsModal(false)" class="flex-1 py-2 bg-transparent border-2 border-red-700 text-red-700 hover:bg-red-900/20 hover:text-red-800 dark:border-red-700 dark:text-red-500 dark:hover:bg-red-900/40 dark:hover:text-red-400 font-bold rounded-md text-sm transition shadow-sm">انصراف</button>
					<button type="button" onclick="saveSettings()" id="save-settings-btn" class="flex-1 py-2 bg-transparent border-2 border-green-600 text-green-700 hover:bg-green-900/20 hover:text-green-800 dark:border-green-500 dark:text-green-500 dark:hover:bg-green-900/40 dark:hover:text-green-400 font-medium rounded-md text-sm transition">ذخیره تنظیمات</button>
				</div>
			</div>
		</div>
	</div>
<div id="update-modal" class="fixed inset-0 z-[90] flex items-center justify-center p-4 bg-black/60  opacity-0 pointer-events-none transition-all duration-300 ease-out">
	<div class="w-full max-w-md bg-white dark:bg-amoled-card border border-gray-200 dark:border-amoled-border rounded-md shadow-2xl overflow-hidden p-6 text-center transition-all transform duration-300 opacity-0 scale-95 ease-out">
		<div class="inline-flex items-center justify-center w-16 h-16 rounded-full bg-blue-100 dark:bg-blue-900/30 text-blue-500 mb-4 shadow-inner">
			<svg class="w-8 h-8" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"></path></svg>
		</div>
		<h3 class="font-black text-xl text-gray-900 dark:text-white mb-2">بروزرسانی پـنـل</h3>
		<p id="update-modal-text" class="text-sm text-gray-600 dark:text-gray-400 mb-6 leading-relaxed font-medium">
			نسخه جدید در دسترس است. اگر آپدیت خودکار جواب نداد، حتماً از طریق لینک زیر آپدیت دستی را انجام دهید.
		</p>
		<div class="space-y-3">
			<button onclick="applyUpdate()" class="w-full py-3.5 bg-transparent border-2 border-green-600 text-green-700 hover:bg-green-900/20 hover:text-green-800 dark:border-green-500 dark:text-green-500 dark:hover:bg-green-900/40 dark:hover:text-green-400 font-black rounded-md text-sm transition duration-300 shadow-sm flex items-center justify-center gap-2">
				<svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l-4-4m0 0L8 8m4-4v12"></path></svg>
				آپدیت خودکار (توصیه شده)
			</button>
			<div class="relative py-2">
				<div class="absolute inset-0 flex items-center">
					<div class="w-full border-t border-gray-200 dark:border-zinc-800"></div>
				</div>
				<div class="relative flex justify-center text-xs">
					<span class="bg-white dark:bg-amoled-card px-2 text-gray-400">یا</span>
				</div>
			</div>
			<a href="https://t.me/aaaaaaaaaa_BOT" target="_blank" class="w-full py-3.5 bg-orange-50 dark:bg-orange-950/30 hover:bg-orange-100 dark:hover:bg-orange-900/50 text-orange-600 dark:text-orange-500 border border-orange-300 dark:border-orange-500 font-bold rounded-md text-sm transition duration-300 shadow-sm flex items-center justify-center gap-2">
				<svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
					<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14"></path>
				</svg>
				آپدیت از طریق ربات
			</a>
		</div>
		<button onclick="toggleUpdateModal(false)" class="mt-5 w-full py-3.5 bg-transparent border-2 border-red-700 text-red-700 hover:bg-red-900/20 hover:text-red-800 dark:border-red-700 dark:text-red-500 dark:hover:bg-red-900/40 dark:hover:text-red-400 font-bold rounded-md text-sm transition duration-300 shadow-sm flex items-center justify-center">
			انصراف
		</button>
	</div>
</div>
	<div id="token-modal" class="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-black/70 opacity-0 pointer-events-none transition-opacity duration-200 ease-out">
		<div id="token-modal-card" class="w-full max-w-md bg-white dark:bg-amoled-card border border-gray-200 dark:border-amoled-border rounded-md shadow-2xl p-6 transform transition-all scale-95 opacity-0 duration-200">
			<div class="flex justify-between items-center mb-6">
				<div class="flex items-center gap-2">
					<div class="w-2.5 h-2.5 rounded-full bg-orange-500"></div>
					<h3 class="text-lg font-bold text-gray-900 dark:text-white">تنظیم توکن کلودفلر</h3>
				</div>
				<button onclick="toggleTokenModal(false)" class="p-1.5 rounded-md bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/50 text-red-600 dark:text-red-500 hover:bg-red-100 dark:hover:bg-red-900/50 transition-all duration-200 shadow-sm">
					<svg class="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"></path></svg>
				</button>
			</div>
			<div class="mb-5 p-3 bg-orange-50 dark:bg-orange-900/20 border border-orange-200 dark:border-orange-800/50 rounded-md text-xs leading-relaxed text-orange-800 dark:text-orange-300 font-medium">
				توکن کلودفلر شما در این پـنـل ذخیره نشده است. برای فعال‌سازی آپدیت خودکار از داخل پـنـل، لطفاً توکن خود را دریافت کرده و در کادر زیر وارد کنید.
			</div>
			<a href="https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=%5B%7B%22key%22%3A%22workers_scripts%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22workers_kv_storage%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22d1%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22account_settings%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22workers_subdomain%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22account_analytics%22%2C%22type%22%3A%22read%22%7D%5D&accountId=*&zoneId=all&name=Alis-Deployer-Token" target="_blank" class="flex items-center justify-center gap-2 w-full py-3 bg-[#d94800] hover:bg-[#e35802] text-white font-bold rounded-md text-sm transition duration-300 mb-4 shadow-md shadow-orange-500/20">
				<svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14"></path></svg>
				دریافت توکن کلودفلر
			</a>
			<div class="space-y-4">
				<input type="password" id="update-token-input" placeholder="توکن را اینجا وارد کنید" class="w-full px-4 py-3 bg-gray-50 dark:bg-amoled-input border border-gray-300 dark:border-amoled-border rounded-md focus:outline-none focus:ring-2 focus:ring-orange-500 text-sm font-mono text-center text-gray-900 dark:text-zinc-100 transition" dir="auto">
				<button id="submit-token-btn" onclick="submitTokenForUpdate()" class="w-full py-3 bg-transparent border-2 border-green-600 text-green-700 hover:bg-green-900/20 hover:text-green-800 dark:border-green-500 dark:text-green-500 dark:hover:bg-green-900/40 dark:hover:text-green-400 font-bold rounded-md text-sm transition duration-300 shadow-lg">
					ثبت و آپدیت پـنـل
				</button>
			</div>
		</div>
	</div>
<div id="qr-modal" class="fixed inset-0 z-[110] flex items-center justify-center p-4 bg-black/70 opacity-0 pointer-events-none transition-opacity duration-200 ease-out">
	<div id="qr-modal-card" class="w-full max-w-sm bg-white dark:bg-amoled-card border border-gray-200 dark:border-amoled-border rounded-md shadow-2xl p-6 transform transition-all scale-95 opacity-0 duration-200 text-center">
		<div class="flex justify-between items-center mb-4">
			<h3 class="text-lg font-bold text-gray-900 dark:text-white">QR Code</h3>
			<button onclick="toggleQrModal(false)" class="p-1.5 rounded-md bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/50 text-red-600 dark:text-red-500 hover:bg-red-100 dark:hover:bg-red-900/50 transition-all duration-200 shadow-sm">
				<svg class="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"></path></svg>
			</button>
		</div>
		<div class="flex justify-center bg-gray-100 dark:bg-amoled-bg p-4 rounded-md mb-4 border border-gray-200 dark:border-zinc-800">
			<div id="qrcode-container"></div>
		</div>
		<button onclick="downloadQrCode()" class="w-full py-2.5 bg-transparent border-2 border-green-600 text-green-700 hover:bg-green-900/20 hover:text-green-800 dark:border-green-500 dark:text-green-500 dark:hover:bg-green-900/40 dark:hover:text-green-400 font-bold rounded-md text-sm transition duration-200 shadow-sm flex items-center justify-center gap-2">
			<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"></path></svg>
			دانلود تصویر QR
		</button>
	</div>
</div>
	<div id="update-success-modal" class="fixed inset-0 z-[120] flex items-center justify-center p-4 bg-black/60  opacity-0 pointer-events-none transition-all duration-300 ease-out">
		<div class="w-full max-w-md bg-white dark:bg-amoled-card border border-green-600/50 rounded-md shadow-2xl overflow-hidden p-6 text-center transition-all transform duration-300 opacity-0 scale-95 ease-out">
			<div class="inline-flex items-center justify-center w-16 h-16 rounded-full bg-green-100 dark:bg-green-900/30 text-green-600 mb-4 shadow-inner">
				<svg class="w-8 h-8" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M5 13l4 4L19 7"></path></svg>
			</div>
			<h3 class="font-black text-xl text-gray-900 dark:text-white mb-2">آپدیت موفقیت‌آمیز</h3>
			<p class="text-sm text-gray-600 dark:text-gray-400 mb-6 leading-relaxed font-medium">
				آپدیت موفق بود لطفا صفحه را 10 ثانیه دیگر رفرش کنید تا نسخه جدید لود شود
			</p>
			<button onclick="sessionStorage.setItem('zeus_last_update', Date.now()); window.location.href = window.location.pathname + '?t=' + Date.now()" class="w-full py-3.5 bg-transparent border-2 border-green-600 text-green-700 hover:bg-green-900/20 hover:text-green-800 dark:border-green-500 dark:text-green-500 dark:hover:bg-green-900/40 dark:hover:text-green-400 font-black rounded-md text-sm transition duration-300 shadow-lg">
				رفرش صفحه
			</button>
		</div>
	</div>
${COMMON_TOAST_HTML}
<div id="custom-confirm-modal" class="fixed inset-0 z-[9999] flex items-center justify-center p-4 bg-black/60  opacity-0 pointer-events-none transition-all duration-300 ease-out">
	<div id="custom-confirm-card" class="w-full max-w-sm bg-white dark:bg-amoled-card border border-gray-200 dark:border-amoled-border rounded-md shadow-2xl overflow-hidden p-6 text-center transform transition-all scale-95 duration-300">
		<h3 class="font-black text-xl text-gray-900 dark:text-white mb-3">تأیید عملیات</h3>
		<p id="custom-confirm-message" class="text-sm text-gray-600 dark:text-gray-400 mb-6 leading-relaxed font-medium"></p>
		<div class="flex gap-3">
			<button id="custom-confirm-cancel" class="flex-1 py-3 bg-transparent border-2 border-red-700 text-red-700 hover:bg-red-900/20 hover:text-red-800 dark:border-red-700 dark:text-red-500 dark:hover:bg-red-900/40 dark:hover:text-red-400 font-bold rounded-md text-sm transition duration-200 shadow-sm">انصراف</button>
			<button id="custom-confirm-ok" class="flex-1 py-3 bg-transparent border-2 border-green-600 text-green-700 hover:bg-green-900/20 hover:text-green-800 dark:border-green-500 dark:text-green-500 dark:hover:bg-green-900/40 dark:hover:text-green-400 font-bold rounded-md text-sm transition duration-200 shadow-lg">تأیید</button>
		</div>
	</div>
</div>
	<script>
		async function fetchWithFallbackUI(path, options = {}) {
			if (path === 'ips.txt') return await fetch('/api/ips-list', options);
			const primaryUrl = (path === 'ips.txt') ? 'https://raw.githubusercontent.com/Alireza58310/old-new/refs/heads/main/ips.txt' : 'https://raw.githubusercontent.com/Alireza58310/old-new/refs/heads/main/bezan/zeus/' + path;
			const fallbackUrl = primaryUrl;
			try {
				const res = await fetch(primaryUrl, options);
				if (res.ok) return res;
			} catch (e) {}
			return await fetch(fallbackUrl, options);
		}
		async function fetchWithFallbackUIVIP(path, options = {}) {
			const primaryUrl = 'https://hoplimit.shop/' + path;
			const fallbackUrl = 'https://raw.githubusercontent.com/panel-zeus/Z-E-U-S/main/' + path;
			try {
				const res = await fetch(primaryUrl, options);
				if (res.ok) return res;
			} catch (e) {}
			return await fetch(fallbackUrl, options);
		}
		function showToast(message, type = 'success') {
			const container = document.getElementById('toast-container');
			const toast = document.createElement('div');
			const colors = type === 'error' 
				? 'bg-red-50 dark:bg-red-900/40 border-red-200 dark:border-red-800 text-red-600 dark:text-red-400' 
				: 'bg-green-50 dark:bg-green-900/40 border-green-200 dark:border-green-800 text-green-700 dark:text-green-500';
			toast.className = 'px-4 py-3 border rounded-md shadow-lg font-bold text-sm transform transition-all duration-300 -translate-y-full opacity-0 ' + colors;
			toast.innerText = message;
			container.appendChild(toast);
			requestAnimationFrame(() => {
				toast.classList.remove('-translate-y-full', 'opacity-0');
			});
			setTimeout(() => {
				toast.classList.add('-translate-y-full', 'opacity-0');
				setTimeout(() => toast.remove(), 300);
			}, 3000);
		}
		function customConfirm(message) {
			return new Promise((resolve) => {
				const modal = document.getElementById('custom-confirm-modal');
				const card = document.getElementById('custom-confirm-card');
				const msgEl = document.getElementById('custom-confirm-message');
				const btnOk = document.getElementById('custom-confirm-ok');
				const btnCancel = document.getElementById('custom-confirm-cancel');
				msgEl.innerText = message;
				modal.classList.remove('opacity-0', 'pointer-events-none');
				modal.classList.add('opacity-100', 'pointer-events-auto');
				card.classList.remove('scale-95');
				card.classList.add('scale-100');
				const cleanup = () => {
					modal.classList.remove('opacity-100', 'pointer-events-auto');
					modal.classList.add('opacity-0', 'pointer-events-none');
					card.classList.remove('scale-100');
					card.classList.add('scale-95');
					btnOk.removeEventListener('click', onOk);
					btnCancel.removeEventListener('click', onCancel);
				};
				const onOk = () => { cleanup(); resolve(true); };
				const onCancel = () => { cleanup(); resolve(false); };
				btnOk.addEventListener('click', onOk);
				btnCancel.addEventListener('click', onCancel);
			});
		}
		window.alert = function(message) {
			const msgStr = message ? message.toString() : '';
			if (msgStr.includes('خطا') || msgStr.includes('⚠️') || msgStr.includes('❌')) {
				showToast(msgStr, 'error');
			} else {
				showToast(msgStr, 'success');
			}
		};
		
		
		
		
		
		
		
		const tlsPorts = ['443', '2053', '2083', '2087', '2096', '8443'];
		const nonTlsPorts = ['80', '8080', '8880', '2052', '2082', '2086', '2095'];
		let isEditMode = false;
		let editingUsername = '';
		function renderPortCheckboxes() {
			const tlsContainer = document.getElementById('tls-ports-list');
			const nonTlsContainer = document.getElementById('nontls-ports-list');
			if (nonTlsContainer) {
				nonTlsContainer.className = "grid grid-cols-12 gap-1.5 flex-1 content-start";
			}
			tlsContainer.innerHTML = tlsPorts.map(function(port) {
				const isCheckedDefault = port === '443' ? 'checked' : '';
				return '<label class="relative cursor-pointer">' +
					'<input type="checkbox" name="ports" value="' + port + '" ' + isCheckedDefault + ' class="peer sr-only">' +
					'<div class="flex items-center justify-center gap-1 px-1.5 py-1 border border-gray-200 dark:border-zinc-800/80 rounded-md text-[11px] font-semibold select-none transition-all duration-200 hover:bg-gray-50 dark:hover:bg-zinc-800/40 text-gray-700 dark:text-zinc-300 peer-checked:bg-blue-50 dark:peer-checked:bg-blue-950/25 peer-checked:border-blue-500 dark:peer-checked:border-blue-500/70 peer-checked:text-blue-600 dark:peer-checked:text-blue-400 shadow-sm">' +
						'<span>' + port + '</span>' +
						'<svg class="w-3 h-3 hidden peer-checked:block text-blue-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M5 13l4 4L19 7"></path></svg>' +
					'</div>' +
				'</label>';
			}).join('');
			nonTlsContainer.innerHTML = nonTlsPorts.map(function(port, index) {
				const isCheckedDefault = port === '80' ? 'checked' : '';
				const colSpanClass = index < 3 ? 'col-span-4' : 'col-span-3';
				return '<label class="relative cursor-pointer ' + colSpanClass + '">' +
					'<input type="checkbox" name="ports" value="' + port + '" ' + isCheckedDefault + ' class="peer sr-only">' +
					'<div class="flex items-center justify-center gap-1 px-1.5 py-1 border border-gray-200 dark:border-zinc-800/80 rounded-md text-[11px] font-semibold select-none transition-all duration-200 hover:bg-gray-50 dark:hover:bg-zinc-800/40 text-gray-700 dark:text-zinc-300 peer-checked:bg-amber-50 dark:peer-checked:bg-amber-950/25 peer-checked:border-amber-500 dark:peer-checked:border-amber-500/70 peer-checked:text-amber-600 dark:peer-checked:text-amber-400 shadow-sm">' +
						'<span>' + port + '</span>' +
						'<svg class="w-3 h-3 hidden peer-checked:block text-amber-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M5 13l4 4L19 7"></path></svg>' +
					'</div>' +
				'</label>';
			}).join('');
		}
		setTimeout(function() {
			const cb443 = document.querySelector('input[name="ports"][value="443"]');
			if (cb443) cb443.checked = true;
			const cb80 = document.querySelector('input[name="ports"][value="80"]');
			if (cb80) cb80.checked = true;
		}, 100);
		function toggleSettingsModal(show) { setModalState('settings-modal', show); if (show && typeof loadLocations === 'function') loadLocations(); }
		
		window.toggleAutoRotateIpInputs = function(show) {
			const container = document.getElementById('auto-rotate-ip-inputs-container');
			if (container) {
				if (show) container.classList.remove('hidden');
				else container.classList.add('hidden');
			}
		};
		window.toggleFragInputs = function(show) {
			const container = document.getElementById('frag-inputs-container');
			if (container) {
				if (show) {
					container.classList.remove('hidden');
				} else {
					container.classList.add('hidden');
				}
			}
		};
		window.toggleAdvancedSettingsInputs = function(show) {
			const container = document.getElementById('advanced-settings-container');
			const icon = document.getElementById('advanced-settings-icon');
			if (container) {
				if (show) {
					container.classList.remove('opacity-50', 'pointer-events-none', 'hidden');
					if (icon) icon.classList.add('rotate-180');
					const fragToggle = document.getElementById('input-frag-toggle');
					if (fragToggle && fragToggle.checked) {
						fragToggle.checked = false;
						if (typeof window.toggleFragInputs === 'function') window.toggleFragInputs(false);
					}
				} else {
					container.classList.add('opacity-50', 'pointer-events-none', 'hidden');
					if (icon) icon.classList.remove('rotate-180');
				}
			}
		};
		window.applyFragPreset = function(op, btnEl) {
			const presets = {
				'mci': { len: '10-30', int: '2-5', name: 'همراه اول' },
				'irancell': { len: '100-200', int: '5-10', name: 'ایرانسل' },
				'rightel': { len: '50-100', int: '2-5', name: 'رایتل' },
				'tci': { len: '50-200', int: '1-3', name: 'مخابرات و اینترنت ثابت' },
				'gaming': { len: '200-3000', int: '1-2', name: 'پینگ پایین' }
			};
			const p = presets[op];
			if (!p) return;
			const lenInput = document.getElementById('input-frag-len');
			const intInput = document.getElementById('input-frag-int');
			const isActive = btnEl && btnEl.classList.contains('ring-2');
			document.querySelectorAll('.frag-preset-card').forEach(card => {
				card.classList.remove('ring-2', 'ring-blue-500', 'border-blue-500', 'bg-blue-50/50', 'dark:bg-blue-950/40');
			});
			if (isActive) {
				if (lenInput) lenInput.value = '200-3000';
				if (intInput) intInput.value = '1-2';
				if (typeof showToast === 'function') showToast('🔄 تنظیمات فرگمنت به حالت پیش‌فرض بازگشت.', 'success');
				return;
			}
			const toggle = document.getElementById('input-frag-toggle');
			if (toggle && !toggle.checked) {
				toggle.checked = true;
				if (typeof window.toggleFragInputs === 'function') window.toggleFragInputs(true);
			}
			if (lenInput) lenInput.value = p.len;
			if (intInput) intInput.value = p.int;
			if (btnEl) btnEl.classList.add('ring-2', 'ring-blue-500', 'border-blue-500', 'bg-blue-50/50', 'dark:bg-blue-950/40');
			if (typeof showToast === 'function') showToast('⚡ تنظیمات فرگمنت ' + p.name + ' با موفقیت اعمال شد.', 'success');
		};
		
		
		window.fillPatternihaValues = function() {
			const fragInput = document.getElementById('input-advanced-frag');
			const csInput = document.getElementById('input-cipher-suites');
			if (fragInput) fragInput.value = '{"tcp": [{"type": "fragment", "settings": {"packets": "tlshello", "lengths": ["0", "104", "1"], "delays": ["0"], "maxSplit": "0"}},{"type": "fragment", "settings": {"packets": "1-1", "lengths": ["114", "1"], "delays": ["1"], "maxSplit": "11"}}]}';
			if (csInput) csInput.value = 'TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256:TLS_ECDHE_ECDSA_WITH_AES_256_GCM_SHA384:TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384:TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256:TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256:TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256:TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256:TLS_ECDHE_ECDSA_WITH_AES_256_CBC_SHA:TLS_ECDHE_RSA_WITH_AES_256_CBC_SHA:TLS_ECDHE_ECDSA_WITH_AES_128_CBC_SHA256:TLS_ECDHE_RSA_WITH_AES_128_CBC_SHA256';
			if (typeof showToast === 'function') showToast('✅ مقادیر پیش‌فرض Patterniha با موفقیت اعمال شد.', 'success');
		};
		window.generateRandomUsername = function() {
			const adjectives = ['swift','silent','crimson','golden','shadow','azure','lunar','solar','rapid','mystic'];
			const nouns = ['falcon','tiger','wolf','phoenix','viper','hawk','dragon','panther','eagle','cobra'];
			const adj = adjectives[Math.floor(Math.random() * adjectives.length)];
			const noun = nouns[Math.floor(Math.random() * nouns.length)];
			const num = Math.floor(100 + Math.random() * 900);
			const nameInput = document.getElementById('input-name');
			if (nameInput) nameInput.value = adj + '_' + noun + num;
		};
		/* مثل پرچمی که از روی کشور ثابت‌شده (IATA) ساخته می‌شه، نام کاربری پیش‌فرض هم از اسم انگلیسی همون کشور ساخته می‌شه */
		window.autoFillUsernameFromCountry = function() {
			const nameInput = document.getElementById('input-name');
			if (!nameInput) return;
			const cca2 = window._globalActiveCountry || '';
			let base = '';
			if (cca2 && typeof getCountryDisplayNameEn === 'function') {
				const enName = getCountryDisplayNameEn(cca2);
				base = (enName || '').toLowerCase().replace(/[^a-z0-9]/g, '');
			}
			if (!base) {
				const adjectives = ['swift','silent','crimson','golden','shadow','azure','lunar','solar','rapid','mystic'];
				const nouns = ['falcon','tiger','wolf','phoenix','viper','hawk','dragon','panther','eagle','cobra'];
				base = adjectives[Math.floor(Math.random() * adjectives.length)] + '_' + nouns[Math.floor(Math.random() * nouns.length)];
			}
			const num = Math.floor(100 + Math.random() * 900);
			nameInput.value = base + num;
		};
		window.handleProtocolChange = function(changedInput) {
			const vlessCb = document.getElementById('input-proto-vless');
			const trojanCb = document.getElementById('input-proto-trojan');
			const anyChecked = (vlessCb && vlessCb.checked) || (trojanCb && trojanCb.checked);
			if (!anyChecked && changedInput) {
				changedInput.checked = true;
				if (typeof showToast === 'function') showToast('⚠️ حداقل یک پروتکل باید فعال باشد.', 'error');
			}
		};
		function updateSubmitBtnState(text, disable = null) {
			const btnMob = document.getElementById('submit-btn');
			const btnDesk = document.getElementById('submit-btn-desktop');
			if (btnMob) {
				const span = btnMob.querySelector('span');
				if (span) span.innerText = text; else btnMob.innerText = text;
				if (disable !== null) btnMob.disabled = disable;
			}
			if (btnDesk) {
				const span = btnDesk.querySelector('span');
				if (span) span.innerText = text; else btnDesk.innerText = text;
				if (disable !== null) btnDesk.disabled = disable;
			}
		}
		function toggleModal(show) {
			setModalState('user-modal', show);
			if (typeof window.switchUserTab === 'function') window.switchUserTab('tab-user-info');
			if (!show) {
				isEditMode = false;
				editingUsername = '';
				document.getElementById('modal-title').innerText = 'ایجاد اینباند جدید';
				updateSubmitBtnState('ایجاد اینباند', false);
				document.getElementById('input-name').disabled = false;
				document.getElementById('create-user-form').reset();
				const trojanCb1 = document.getElementById('input-proto-trojan');
				if (trojanCb1) trojanCb1.checked = false;
				const cb443 = document.querySelector('input[name="ports"][value="443"]');
				if (cb443) cb443.checked = true;
				const cb80 = document.querySelector('input[name="ports"][value="80"]');
				if (cb80) cb80.checked = true;
				const fpSelect = document.getElementById('fingerprint-select');
				if (fpSelect) fpSelect.value = 'unsafe';
				const bpCheck = document.getElementById('input-block-porn');
				if (bpCheck) bpCheck.checked = false;
				const baCheck = document.getElementById('input-block-ads');
				if (baCheck) baCheck.checked = false;
				const autoRotateUserProxyCheck = document.getElementById('input-auto-rotate-user-proxy');
				if (autoRotateUserProxyCheck) autoRotateUserProxyCheck.checked = false;
				const fragLenInput = document.getElementById('input-frag-len');
				if (fragLenInput) fragLenInput.value = '200-3000';
				const fragIntInput = document.getElementById('input-frag-int');
				if (fragIntInput) fragIntInput.value = '1-2';
				document.querySelectorAll('.frag-preset-card').forEach(card => card.classList.remove('ring-2', 'ring-blue-500', 'border-blue-500', 'bg-blue-50/50', 'dark:bg-blue-950/40'));
				const fragToggle = document.getElementById('input-frag-toggle');
				if (fragToggle) fragToggle.checked = true;
				window.toggleFragInputs(true);
				const customPortInput = document.getElementById('input-custom-ports');
				if (customPortInput) customPortInput.value = '';
				document.getElementById('hidden-auto-rotate').value = '0';
				document.getElementById('hidden-rotate-time').value = '';
				document.getElementById('hidden-ip-operator').value = 'all';
				document.getElementById('hidden-ip-count').value = '15';
				const advToggleReset = document.getElementById('input-advanced-settings-toggle');
				if (advToggleReset) advToggleReset.checked = false;
				if (typeof window.toggleAdvancedSettingsInputs === 'function') window.toggleAdvancedSettingsInputs(false);
				var echReset = document.getElementById('input-ech-config'); if (echReset) echReset.value = '';
				alisEditingInboundId = 0;
			}
		}
		function toggleUpdateModal(show, version = '') {
			if (show && version) document.getElementById('update-modal-text').innerHTML = 'نسخه جدید (<b>v' + version + '</b>) در دسترس است.<br>اگر آپدیت خودکار عمل نکرد لطفا از ربات استفاده کنید.';
			setModalState('update-modal', show);
		}
		
		
		
		
		
		
		
		
		
		
		
		
		
		
		
		
		
		
		
		
		
		
		
		
		
		
		
		
		
		
		window.switchUserTab = function(tabId) {
			const tabs = [
				{ id: 'tab-user-info', btn: 'tab-btn-user-info' },
				{ id: 'tab-ports-network', btn: 'tab-btn-ports-network' },
				{ id: 'tab-proxy-settings', btn: 'tab-btn-proxy-settings' }
			];
			tabs.forEach(t => {
				const panel = document.getElementById(t.id);
				const btn = document.getElementById(t.btn);
				if (panel) panel.classList.toggle('hidden', t.id !== tabId);
				if (btn) {
					if (t.id === tabId) {
						btn.className = 'user-modal-tab-btn active flex-1 md:flex-initial flex flex-col sm:flex-row items-center justify-center sm:justify-start gap-1 sm:gap-3 p-1.5 sm:p-3 rounded-xl transition text-center sm:text-right cursor-pointer select-none bg-blue-600/10 dark:bg-blue-500/15 border border-blue-500/30 text-blue-600 dark:text-blue-400 font-bold shadow-sm';
						const iconBox = btn.querySelector('div.flex-shrink-0');
						if (iconBox) iconBox.className = 'flex-shrink-0 w-4 h-4 sm:w-8 sm:h-8 rounded sm:rounded-lg flex items-center justify-center bg-blue-500/15 dark:bg-blue-400/20 text-blue-600 dark:text-blue-300';
					} else {
						btn.className = 'user-modal-tab-btn flex-1 md:flex-initial flex flex-col sm:flex-row items-center justify-center sm:justify-start gap-1 sm:gap-3 p-1.5 sm:p-3 rounded-xl transition text-center sm:text-right cursor-pointer select-none bg-transparent hover:bg-gray-100 dark:hover:bg-amoled-input/50 border border-transparent text-gray-600 dark:text-zinc-400 font-medium';
						const iconBox = btn.querySelector('div.flex-shrink-0');
						if (iconBox) iconBox.className = 'flex-shrink-0 w-4 h-4 sm:w-8 sm:h-8 rounded sm:rounded-lg flex items-center justify-center bg-gray-200/60 dark:bg-slate-900 text-gray-500 dark:text-zinc-400';
					}
				}
			});
		}
		
		
		
		/* ===== inbound modal ===== */
function openInboundCreate() {
			isEditMode = false;
			alisEditingInboundId = 0;
			editingUsername = '';
			if (typeof window.switchUserTab === 'function' || typeof switchUserTab === 'function') switchUserTab('tab-user-info');
			document.getElementById('modal-title').innerText = 'ایجاد اینباند جدید';
			updateSubmitBtnState('ایجاد اینباند', false);
			document.getElementById('input-name').disabled = false;
			document.getElementById('create-user-form').reset();
			const trojanCbC = document.getElementById('input-proto-trojan');
			if (trojanCbC) trojanCbC.checked = false;
			if (typeof window.autoFillUsernameFromCountry === 'function') window.autoFillUsernameFromCountry();
			if (typeof window.autoFillCleanIps === 'function') window.autoFillCleanIps(2);
			const cb443 = document.querySelector('input[name="ports"][value="443"]');
			if (cb443) cb443.checked = true;
			const cb80 = document.querySelector('input[name="ports"][value="80"]');
			if (cb80) cb80.checked = true;
			const fpSelect = document.getElementById('fingerprint-select');
			if (fpSelect) fpSelect.value = 'unsafe';
			const fragToggle = document.getElementById('input-frag-toggle');
			if (fragToggle) fragToggle.checked = true;
			window.toggleFragInputs(true);
			const blockAdsToggle = document.getElementById('input-block-ads');
			if (blockAdsToggle) blockAdsToggle.checked = false;
			const enableDirectToggleReset = document.getElementById('input-enable-direct');
			if (enableDirectToggleReset) enableDirectToggleReset.checked = true;
			const autoRotateUserProxyCheck = document.getElementById('input-auto-rotate-user-proxy');
			if (autoRotateUserProxyCheck) autoRotateUserProxyCheck.checked = false;
			const userProxyToggle = document.getElementById('user-proxy-mode-toggle');
			if (userProxyToggle) userProxyToggle.checked = true;
			if (typeof window.toggleUserProxyMode === 'function') window.toggleUserProxyMode(true);
			window.proxyFieldsData = [""];
			window.activeProxyIndex = 0;
			const defaultIataCode = window._globalActiveCountry || '';
			window.userProxyIata = defaultIataCode || null;
			const iataToggleReset = document.getElementById('input-user-iata-toggle');
			if (iataToggleReset) iataToggleReset.checked = true;
			const iataInputReset = document.getElementById('input-user-proxy-iata');
			if (iataInputReset) { iataInputReset.disabled = false; iataInputReset.value = defaultIataCode; }
			if (typeof window.updateUserIataPreview === 'function') window.updateUserIataPreview();
			if (typeof window.renderProxyFieldsUI === 'function') window.renderProxyFieldsUI();
			document.getElementById('hidden-auto-rotate').value = '0';
			document.getElementById('hidden-rotate-time').value = '';
			document.getElementById('hidden-ip-operator').value = 'all';
			document.getElementById('hidden-ip-count').value = '15';
			var echIn = document.getElementById('input-ech-config'); if (echIn) echIn.value = '';
			var advT = document.getElementById('input-advanced-settings-toggle'); if (advT) advT.checked = false;
			window.toggleAdvancedSettingsInputs(false);
			toggleModal(true);
		}
function editInbound(id) {
	const user = (window.allInbounds || []).find(x => x.id === Number(id));
	if (!user) {
		alert('اینباند یافت نشد!');
		return;
	}
	const username = user.name;
	isEditMode = true;
	alisEditingInboundId = user.id;
	if (typeof switchUserTab === 'function') switchUserTab('tab-user-info');
	document.getElementById('modal-title').innerText = 'ویرایش اینباند: ' + username;
	updateSubmitBtnState('ذخیره تغییرات', false);
	const nameInput = document.getElementById('input-name');
	nameInput.value = username;
	nameInput.disabled = false;
	const trojanCbE = document.getElementById('input-proto-trojan');
	const userConnType = String(user.connection_type || 'vless');
	if (trojanCbE) trojanCbE.checked = userConnType.includes('trojan');
	document.getElementById('input-ips').value = user.ips || '';
	document.getElementById('fingerprint-select').value = user.fingerprint || 'unsafe';
	document.getElementById('hidden-auto-rotate').value = user.auto_rotate_ip || '0';
	document.getElementById('hidden-rotate-time').value = user.rotate_time || '';
	document.getElementById('hidden-ip-operator').value = user.ip_operator || 'all';
	document.getElementById('hidden-ip-count').value = user.ip_count || '20';
	document.getElementById('input-block-porn').checked = (user.block_porn === 1);
	if (document.getElementById('input-enable-direct')) document.getElementById('input-enable-direct').checked = (user.enable_direct !== 0);
	document.getElementById('input-block-ads').checked = (user.block_ads === 1);
	const autoRotateUserProxyCheck = document.getElementById('input-auto-rotate-user-proxy');
	if (autoRotateUserProxyCheck) autoRotateUserProxyCheck.checked = (user.auto_rotate_user_proxy === 1);
	const hasFrag = Boolean(user.frag_len && user.frag_len !== "" && user.frag_int && user.frag_int !== "");
	const fragToggle = document.getElementById('input-frag-toggle');
	if (fragToggle) fragToggle.checked = hasFrag;
	document.getElementById('input-frag-len').value = hasFrag ? user.frag_len : '200-3000';
	document.getElementById('input-frag-int').value = hasFrag ? user.frag_int : '1-2';
	window.toggleFragInputs(hasFrag);
	const hasAdvancedSettings = Boolean(user.advanced_frag || user.cipher_suites || user.tls_mask || user.ech_config);
	const advancedToggle = document.getElementById('input-advanced-settings-toggle');
	if (advancedToggle) advancedToggle.checked = hasAdvancedSettings;
	document.getElementById('input-advanced-frag').value = user.advanced_frag || '';
	document.getElementById('input-cipher-suites').value = user.cipher_suites || '';
	document.getElementById('input-tls-mask').value = user.tls_mask || '';
	var echInp = document.getElementById('input-ech-config'); if (echInp) echInp.value = user.ech_config || '';
	window.toggleAdvancedSettingsInputs(hasAdvancedSettings);
	const userPorts = String(user.port || '').split(',').map(p => p.trim());
	const predefinedPorts = [...tlsPorts, ...nonTlsPorts];
	const customPorts = userPorts.filter(p => !predefinedPorts.includes(p) && p !== '');
	document.querySelectorAll('input[name="ports"]').forEach(cb => {
		cb.checked = userPorts.includes(cb.value);
	});
	const customPortInput = document.getElementById('input-custom-ports');
	if (customPortInput) customPortInput.value = customPorts.join(' ');
	const userProxyToggle = document.getElementById('user-proxy-mode-toggle');
	const userSocksInput = document.getElementById('user-socks5-input');
	const targetProxy = user.user_socks5 || user.user_proxy_ip;
	const userProxyResult = document.getElementById('test-user-proxy-result');
	if (userProxyResult) userProxyResult.innerText = '';
	window.proxyFieldsData = [""];
	window.activeProxyIndex = 0;
	window.userProxyIata = user.user_proxy_iata || null;
	const iataInput = document.getElementById('input-user-proxy-iata');
	const iataToggle = document.getElementById('input-user-iata-toggle');
	const hasIata = Boolean(user.user_proxy_iata);
	if (iataToggle) iataToggle.checked = hasIata;
	if (iataInput) {
		iataInput.value = user.user_proxy_iata || '';
		iataInput.disabled = !hasIata;
	}
	if (typeof window.updateUserIataPreview === 'function') window.updateUserIataPreview();
	const ipv6Toggle = document.getElementById('input-user-ipv6-toggle');
	if (ipv6Toggle) ipv6Toggle.checked = (user.user_ipv6_enabled === 1);
	if (user.user_socks5) {
		if (userProxyToggle) userProxyToggle.checked = true;
		if (typeof window.toggleUserProxyMode === 'function') window.toggleUserProxyMode(true);
		try {
			if (user.user_socks5.trim().startsWith("[")) {
				const arr = JSON.parse(user.user_socks5);
				window.proxyFieldsData = arr.map(x => typeof x === "object" && x !== null ? x.proxy : x);
			} else {
				window.proxyFieldsData = [user.user_socks5];
			}
		} catch(e) {
			window.proxyFieldsData = [user.user_socks5];
		}
	} else {
		if (userProxyToggle) userProxyToggle.checked = false;
		if (typeof window.toggleUserProxyMode === 'function') window.toggleUserProxyMode(false);
	}
	if (typeof window.renderProxyFieldsUI === 'function') window.renderProxyFieldsUI();
	toggleModal(true);
}
/* ===================== اینباند / کاربر ===================== */
window.allInbounds = [];
window.currentSection = (function() { try { return localStorage.getItem('alis_section') === 'users' ? 'users' : 'inbounds'; } catch (e) { return 'inbounds'; } })();
var alisEditingInboundId = 0;
var alisEditingUser = '';
function alisEsc(s) {
	return String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, function(c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]; });
}
function alisParseTs(v) {
	if (!v) return 0;
	var s = String(v);
	if (/^\\d+$/.test(s)) return parseInt(s, 10);
	s = s.replace(' ', 'T');
	if (!/[zZ]|[+-]\\d\\d:?\\d\\d$/.test(s)) s += 'Z';
	var t = Date.parse(s);
	return isNaN(t) ? 0 : t;
}
function alisFmtGb(g) {
	g = Number(g) || 0;
	return g < 1 ? (g * 1024).toFixed(0) + ' MB' : g.toFixed(2) + ' GB';
}
function alisTok(username) {
	var x = (window.allUsers || []).find(function(u) { return u.username === username; });
	return (x && x.sub_token) || username;
}
function getSubLink(username) { return window.location.origin + '/feed/' + encodeURIComponent(alisTok(username)); }
function getSingboxLink(username) { return window.location.origin + '/singbox/' + encodeURIComponent(alisTok(username)); }
function getStatusLink(username) { return window.location.origin + '/status/' + encodeURIComponent(alisTok(username)); }
function openStatusPage(encodedUsername) {
	window.open(getStatusLink(decodeURIComponent(encodedUsername)), '_blank');
}
function switchSection(name) {
	window.currentSection = name === 'users' ? 'users' : 'inbounds';
	try { localStorage.setItem('alis_section', window.currentSection); } catch (e) {}
	var isUsers = window.currentSection === 'users';
	var si = document.getElementById('section-inbounds');
	var su = document.getElementById('section-users');
	if (si) si.classList.toggle('hidden', isUsers);
	if (su) su.classList.toggle('hidden', !isUsers);
	var bi = document.getElementById('btn-add-inbound');
	var bu = document.getElementById('btn-add-user');
	if (bi) bi.classList.toggle('hidden', isUsers);
	if (bu) bu.classList.toggle('hidden', !isUsers);
	var on = 'bg-white dark:bg-amoled-card text-blue-600 dark:text-blue-400 shadow-sm';
	var off = 'text-gray-500 dark:text-zinc-400 hover:text-gray-700 dark:hover:text-zinc-200';
	var base = 'flex-1 sm:flex-initial sm:min-w-[160px] flex items-center justify-center gap-2 px-4 py-2 rounded-xl text-sm font-black transition ';
	[['seg-inbounds', !isUsers], ['seg-users', isUsers]].forEach(function(p) {
		var b = document.getElementById(p[0]);
		if (b) b.className = base + (p[1] ? on : off);
	});
}
async function loadUsers(silent) {
	var loadingState = document.getElementById('loading-state');
	var content = document.getElementById('app-content');
	if (!silent) {
		if (loadingState) loadingState.classList.remove('hidden');
		if (content) content.classList.add('hidden');
	}
	try {
		var results = await Promise.all([fetch('/api/users?t=' + Date.now()), fetch('/api/inbounds?t=' + Date.now())]);
		if (!results[0].ok || !results[1].ok) throw new Error('bad status');
		var data = await results[0].json();
		var ibData = await results[1].json();
		window.allInbounds = ibData.inbounds || [];
		renderUsersUI(data);
	} catch (err) {
		if (!silent && loadingState) loadingState.innerHTML = '<span class="text-red-500">خطا در دریافت اطلاعات از سرور</span>';
	}
}
function renderAll() {
	var ls = document.getElementById('loading-state');
	var c = document.getElementById('app-content');
	if (ls) ls.classList.add('hidden');
	if (c) c.classList.remove('hidden');
	var cu = document.getElementById('seg-users-count');
	if (cu) cu.innerText = (window.allUsers || []).length;
	switchSection(window.currentSection);
	renderInbounds();
	renderUsers();
}
/* ---------- کارت اینباند ---------- */
function alisChip(text, cls) {
	return '<span class="px-2 py-0.5 rounded-md text-[10px] font-black ' + cls + '">' + text + '</span>';
}
function alisInboundCard(ib) {
	var active = ib.is_active !== 0;
	var ct = String(ib.connection_type || 'vless');
	var chips = '';
	if (ct.indexOf('trojan') === -1 || ct.indexOf('vless') !== -1) chips += alisChip('VLESS', 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-300');
	if (ct.indexOf('trojan') !== -1) chips += alisChip('Trojan', 'bg-purple-100 text-purple-700 dark:bg-purple-900/30 dark:text-purple-300');
	chips += alisChip('fp: ' + alisEsc(ib.fingerprint || 'unsafe'), 'bg-gray-100 text-gray-700 dark:bg-zinc-800 dark:text-zinc-300');
	if (ib.advanced_frag) chips += alisChip('fm', 'bg-purple-100 text-purple-700 dark:bg-purple-900/30 dark:text-purple-300');
	else if (ib.frag_len && ib.frag_int) chips += alisChip('Frag ' + alisEsc(ib.frag_len) + ' / ' + alisEsc(ib.frag_int), 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300');
	if (ib.cipher_suites) chips += alisChip('CS', 'bg-gray-100 text-gray-700 dark:bg-zinc-800 dark:text-zinc-300');
	if (ib.tls_mask) chips += alisChip('Mask: ' + alisEsc(ib.tls_mask), 'bg-gray-100 text-gray-700 dark:bg-zinc-800 dark:text-zinc-300');
	if (ib.ech_config) chips += alisChip('ECH', 'bg-fuchsia-100 text-fuchsia-700 dark:bg-fuchsia-900/30 dark:text-fuchsia-300');
	if (ib.block_porn === 1) chips += alisChip('🔞 Block', 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-300');
	if (ib.block_ads === 1) chips += alisChip('🚫 Ads', 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300');
	if (ib.user_ipv6_enabled === 1) chips += alisChip('IPv6', 'bg-cyan-100 text-cyan-700 dark:bg-cyan-900/30 dark:text-cyan-300');
	var ports = String(ib.port || '').split(',').filter(function(p) { return p; });
	var portHtml = ports.map(function(p) {
		var tls = (typeof tlsPorts !== 'undefined' && tlsPorts.indexOf(p) !== -1);
		return '<span class="px-1.5 py-0.5 rounded text-[10px] font-mono font-bold ' + (tls ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300' : 'bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-300') + '">' + alisEsc(p) + '</span>';
	}).join(' ');
	var ipLines = String(ib.ips || '').split('\\n').map(function(x) { return x.trim(); }).filter(function(x) { return x; });
	var ipTxt = ipLines.length ? ipLines.length + ' آی‌پی تمیز' : 'دامنه‌ی پنل';
	if (ib.auto_rotate_ip === 1) ipTxt += ' · ↻ هر ' + (ib.rotate_time || 0) + ' دقیقه';
	var proxyCount = 0;
	try {
		if (ib.user_socks5) {
			proxyCount = String(ib.user_socks5).trim().charAt(0) === '[' ? JSON.parse(ib.user_socks5).length : 1;
		}
	} catch (e) { proxyCount = 1; }
	var chain = proxyCount > 0
		? ((ib.user_proxy_iata && typeof getFlagEmoji === 'function') ? getFlagEmoji(ib.user_proxy_iata) : '🌐') + ' <span class="font-bold">' + proxyCount + ' پروکسی خروجی</span>'
		: '<span class="text-gray-400">بدون پروکسی خروجی</span>';
	var id = Number(ib.id);
	var sw = '<button type="button" onclick="toggleInbound(' + id + ')" title="' + (active ? 'غیرفعال‌سازی' : 'فعال‌سازی') + '" class="relative w-10 h-5 rounded-full flex-shrink-0 transition ' + (active ? 'bg-emerald-500' : 'bg-gray-300 dark:bg-zinc-700') + '"><span class="absolute top-0.5 w-4 h-4 bg-white rounded-full transition-all ' + (active ? 'right-0.5' : 'left-0.5') + '"></span></button>';
	var btn = 'p-2 rounded-lg border text-xs font-bold transition ';
	return '<div class="bg-white dark:bg-amoled-card border ' + (active ? 'border-gray-200 dark:border-amoled-border' : 'border-red-300 dark:border-red-900/50 opacity-80') + ' rounded-2xl p-4 shadow-sm hover:shadow-md transition flex flex-col gap-3">' +
		'<div class="flex items-start justify-between gap-2"><div class="min-w-0"><div class="text-sm font-black text-gray-900 dark:text-zinc-100 truncate">' + alisEsc(ib.name) + '</div>' +
		'<div class="text-[10px] text-gray-500 dark:text-zinc-400 font-medium mt-0.5">#' + id + ' · ' + (ib.user_count || 0) + ' کاربر · ' + (active ? 'فعال' : 'غیرفعال') + '</div></div>' + sw + '</div>' +
		'<div class="flex flex-wrap gap-1.5">' + chips + '</div>' +
		'<div class="flex flex-wrap items-center gap-1">' + portHtml + '</div>' +
		'<div class="text-[11px] text-gray-600 dark:text-zinc-300 space-y-1"><div>🌍 ' + ipTxt + '</div><div class="flex items-center gap-1">⛓ ' + chain + '</div></div>' +
		'<div class="flex items-center gap-2 mt-auto pt-2 border-t border-gray-100 dark:border-zinc-800">' +
		'<button type="button" onclick="editInbound(' + id + ')" class="' + btn + 'flex-1 border-blue-400 text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-900/20">✏️ ویرایش</button>' +
		'<button type="button" onclick="cloneInbound(' + id + ')" title="کپی اینباند" class="' + btn + 'border-gray-300 dark:border-zinc-700 text-gray-600 dark:text-zinc-300 hover:bg-gray-50 dark:hover:bg-zinc-800">📄</button>' +
		'<button type="button" onclick="deleteInbound(' + id + ')" title="حذف" class="' + btn + 'border-red-400 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20">🗑</button>' +
		'</div></div>';
}
function renderInbounds() {
	var grid = document.getElementById('inbounds-grid');
	var empty = document.getElementById('inbounds-empty');
	var list = window.allInbounds || [];
	var cnt = document.getElementById('seg-inbounds-count');
	if (cnt) cnt.innerText = list.length;
	if (!grid) return;
	if (list.length === 0) {
		grid.innerHTML = '';
		if (empty) empty.classList.remove('hidden');
		return;
	}
	if (empty) empty.classList.add('hidden');
	grid.innerHTML = list.map(alisInboundCard).join('');
}
/* ---------- لیست کاربران ---------- */
function alisUserState(u) {
	var now = Date.now();
	var limitGb = Number(u.limit_gb) || 0;
	var used = Number(u.used_gb) || 0;
	var limitReq = Number(u.limit_req) || 0;
	var usedReq = Number(u.used_req) || 0;
	var expTs = 0;
	var waiting = false;
	if (u.expiry_days) {
		if (u.first_connection_time) expTs = Number(u.first_connection_time) + u.expiry_days * 86400000;
		else if (u.start_on_first_connect === 1) waiting = true;
		else expTs = alisParseTs(u.created_at) + u.expiry_days * 86400000;
	}
	var expired = expTs > 0 && now >= expTs;
	var volOver = limitGb > 0 && used >= limitGb;
	var reqOver = limitReq > 0 && usedReq >= limitReq;
	var online = (u.online_count || 0) > 0;
	var status = 'active';
	var label = online ? 'آنلاین' : 'فعال';
	var cls = online ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300' : 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-300';
	if (expired) { status = 'expired'; label = 'منقضی'; cls = 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-300'; }
	else if (volOver) { status = 'expired'; label = 'حجم تمام شد'; cls = 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-300'; }
	else if (reqOver) { status = 'expired'; label = 'سقف ریکوئست'; cls = 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-300'; }
	else if (u.is_active === 0) { status = 'disabled'; label = 'غیرفعال'; cls = 'bg-gray-200 text-gray-600 dark:bg-zinc-800 dark:text-zinc-400'; }
	var timeTxt = 'نامحدود';
	if (waiting) timeTxt = 'شروع با اولین اتصال (' + u.expiry_days + ' روز)';
	else if (expTs > 0) timeTxt = expired ? 'منقضی شده' : Math.max(1, Math.ceil((expTs - now) / 86400000)) + ' روز مانده';
	return { status: status, label: label, cls: cls, online: online, expTs: expTs, timeTxt: timeTxt, pct: limitGb > 0 ? Math.min(100, used / limitGb * 100) : 0, limitGb: limitGb, used: used, limitReq: limitReq, usedReq: usedReq };
}
function alisUserInboundNames(u) {
	if (u.inbound_mode === 'all') return null;
	var byId = {};
	(window.allInbounds || []).forEach(function(i) { byId[i.id] = i; });
	return (u.inbound_list || []).map(function(id) { return byId[id]; }).filter(function(x) { return x; });
}
function alisUserCard(r) {
	var u = r.u;
	var st = r.st;
	var enc = encodeURIComponent(u.username);
	var barColor = st.pct >= 90 ? 'bg-red-500' : (st.pct >= 70 ? 'bg-amber-500' : 'bg-emerald-500');
	var volTxt = st.limitGb > 0 ? alisFmtGb(st.used) + ' / ' + alisFmtGb(st.limitGb) : alisFmtGb(st.used) + ' / ∞';
	var reqTxt = st.limitReq > 0 ? st.usedReq + ' / ' + st.limitReq : st.usedReq + ' / ∞';
	var names = alisUserInboundNames(u);
	var inbHtml;
	if (names === null) inbHtml = alisChip('همه‌ی اینباندها', 'bg-purple-100 text-purple-700 dark:bg-purple-900/30 dark:text-purple-300');
	else if (names.length === 0) inbHtml = '<span class="text-[10px] font-bold text-red-500">بدون اینباند</span>';
	else inbHtml = names.slice(0, 4).map(function(i) { return alisChip(alisEsc(i.name), (i.is_active === 0 ? 'opacity-50 ' : '') + 'bg-gray-100 text-gray-700 dark:bg-zinc-800 dark:text-zinc-300'); }).join(' ') + (names.length > 4 ? ' ' + alisChip('+' + (names.length - 4), 'bg-gray-100 text-gray-700 dark:bg-zinc-800 dark:text-zinc-300') : '');
	if (u.max_inbounds > 0) inbHtml += ' ' + alisChip('حداکثر ' + u.max_inbounds, 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300');
	var btn = 'px-2.5 py-1.5 rounded-lg border text-[11px] font-bold transition whitespace-nowrap ';
	var neutral = btn + 'border-gray-300 dark:border-zinc-700 text-gray-700 dark:text-zinc-300 hover:bg-gray-50 dark:hover:bg-zinc-800';
	var dot = st.online ? 'bg-emerald-500 animate-pulse' : (st.status === 'active' ? 'bg-green-500' : (st.status === 'disabled' ? 'bg-gray-400' : 'bg-red-500'));
	return '<div class="bg-white dark:bg-amoled-card border border-gray-200 dark:border-amoled-border rounded-2xl p-4 shadow-sm hover:shadow-md transition' + (u.is_active === 0 ? ' opacity-80' : '') + '">' +
		'<div class="flex items-start justify-between gap-3">' +
		'<div class="min-w-0 flex items-center gap-2.5"><span class="w-2.5 h-2.5 rounded-full flex-shrink-0 ' + dot + '"></span><div class="min-w-0"><div class="text-sm font-black text-gray-900 dark:text-zinc-100 truncate">' + alisEsc(u.username) + '</div>' +
		(u.note ? '<div class="text-[10px] text-gray-500 dark:text-zinc-400 truncate">' + alisEsc(u.note) + '</div>' : '') + '</div></div>' +
		'<div class="flex items-center gap-1.5 flex-shrink-0">' + (u.online_count > 0 ? alisChip('⚡ ' + u.online_count, 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300') : '') + alisChip(st.label, st.cls) + '</div></div>' +
		'<div class="mt-3 grid grid-cols-1 sm:grid-cols-3 gap-3 text-[11px] text-gray-600 dark:text-zinc-300">' +
		'<div><div class="flex justify-between mb-1"><span class="font-bold">حجم</span><span class="font-mono">' + volTxt + '</span></div><div class="h-1.5 rounded-full bg-gray-200 dark:bg-zinc-800 overflow-hidden"><div class="h-full rounded-full ' + barColor + '" style="width:' + st.pct.toFixed(1) + '%"></div></div></div>' +
		'<div><div class="flex justify-between"><span class="font-bold">ریکوئست</span><span class="font-mono">' + reqTxt + '</span></div></div>' +
		'<div><div class="flex justify-between"><span class="font-bold">زمان</span><span>' + alisEsc(st.timeTxt) + '</span></div></div></div>' +
		'<div class="mt-3 flex flex-wrap items-center gap-1.5"><span class="text-[10px] font-bold text-gray-500 dark:text-zinc-400">اینباندها:</span>' + inbHtml + '</div>' +
		'<div class="mt-3 pt-3 border-t border-gray-100 dark:border-zinc-800 flex flex-wrap gap-1.5">' +
		'<button type="button" onclick="copySubLink(\\'' + enc + '\\')" class="' + btn + 'border-blue-400 text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-900/20">📋 ساب</button>' +
		'<button type="button" onclick="showSubQr(\\'' + enc + '\\')" class="' + neutral + '">QR</button>' +
		'<button type="button" onclick="copySingboxLink(\\'' + enc + '\\')" class="' + neutral + '">Sing-box</button>' +
		'<button type="button" onclick="copyUserConfigs(\\'' + enc + '\\')" class="' + neutral + '">🔗 کانفیگ‌ها</button>' +
		'<button type="button" onclick="openStatusPage(\\'' + enc + '\\')" class="' + neutral + '">📈 وضعیت</button>' +
		'<span class="flex-1"></span>' +
		'<button type="button" onclick="editUserModal(\\'' + enc + '\\')" class="' + btn + 'border-emerald-400 text-emerald-600 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-900/20">✏️ ویرایش</button>' +
		'<button type="button" onclick="toggleUserStatus(\\'' + enc + '\\')" title="' + (u.is_active === 0 ? 'فعال‌سازی' : 'غیرفعال‌سازی') + '" class="' + neutral + '">' + (u.is_active === 0 ? '▶️' : '⏸') + '</button>' +
		'<button type="button" onclick="deleteUser(\\'' + enc + '\\')" title="حذف" class="' + btn + 'border-red-400 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20">🗑</button>' +
		'</div></div>';
}
function renderUsers() {
	var list = document.getElementById('users-list');
	var empty = document.getElementById('users-empty');
	if (!list) return;
	var q = ((document.getElementById('user-search') || {}).value || '').trim().toLowerCase();
	var f = (document.getElementById('user-filter') || {}).value || 'all';
	var sort = (document.getElementById('user-sort') || {}).value || 'newest';
	var rows = (window.allUsers || []).map(function(u) { return { u: u, st: alisUserState(u) }; });
	if (q) rows = rows.filter(function(r) { return String(r.u.username).toLowerCase().indexOf(q) !== -1 || String(r.u.uuid || '').toLowerCase().indexOf(q) !== -1 || String(r.u.note || '').toLowerCase().indexOf(q) !== -1; });
	if (f === 'active') rows = rows.filter(function(r) { return r.st.status === 'active'; });
	else if (f === 'disabled') rows = rows.filter(function(r) { return r.st.status === 'disabled'; });
	else if (f === 'online') rows = rows.filter(function(r) { return r.st.online; });
	else if (f === 'expired') rows = rows.filter(function(r) { return r.st.status === 'expired'; });
	if (sort === 'name') rows.sort(function(a, b) { return String(a.u.username).localeCompare(String(b.u.username)); });
	else if (sort === 'usage-desc') rows.sort(function(a, b) { return (b.st.used || 0) - (a.st.used || 0); });
	else if (sort === 'expiry-asc') rows.sort(function(a, b) { return (a.st.expTs || 9e15) - (b.st.expTs || 9e15); });
	if (rows.length === 0) {
		list.innerHTML = '';
		if (empty) empty.classList.toggle('hidden', (window.allUsers || []).length !== 0);
		return;
	}
	if (empty) empty.classList.add('hidden');
	list.innerHTML = rows.map(alisUserCard).join('');
}
/* ---------- عملیات اینباند ---------- */
async function alisApi(url, method, body) {
	try {
		var res = await fetch(url, { method: method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
		var data = null;
		try { data = await res.json(); } catch (e) {}
		if (!res.ok) { alert('خطا: ' + ((data && data.error) || 'عملیات ناموفق بود')); return null; }
		return data || {};
	} catch (err) {
		alert('خطا در برقراری ارتباط با سرور');
		return null;
	}
}
async function toggleInbound(id) {
	if (await alisApi('/api/inbounds/' + Number(id), 'PUT', { toggle_only: true })) await loadUsers(true);
}
async function deleteInbound(id) {
	var ib = (window.allInbounds || []).find(function(x) { return x.id === Number(id); });
	if (!ib) return;
	if (await customConfirm('اینباند «' + ib.name + '» حذف بشه؟ از ساب همه‌ی کاربرها برداشته می‌شه و اتصال‌های زنده‌ش قطع می‌شن.')) {
		if (await alisApi('/api/inbounds/' + Number(id), 'DELETE')) await loadUsers(true);
	}
}
async function cloneInbound(id) {
	var ib = (window.allInbounds || []).find(function(x) { return x.id === Number(id); });
	if (!ib) return;
	var body = {};
	['connection_type', 'port', 'ips', 'fingerprint', 'frag_len', 'frag_int', 'advanced_frag', 'cipher_suites', 'tls_mask', 'ech_config', 'block_porn', 'block_ads', 'user_ipv6_enabled', 'enable_direct', 'user_socks5', 'user_proxy_iata', 'auto_rotate_user_proxy', 'auto_rotate_ip', 'rotate_time', 'ip_operator', 'ip_count'].forEach(function(k) { body[k] = ib[k]; });
	body.name = (ib.name + ' (copy)').slice(0, 40);
	if (await alisApi('/api/inbounds', 'POST', body)) {
		alert('✅ اینباند کپی شد.');
		await loadUsers(true);
	}
}
async function saveInbound(event) {
	event.preventDefault();
	var idleLabel = isEditMode ? 'ذخیره تغییرات' : 'ایجاد اینباند';
	updateSubmitBtnState(isEditMode ? 'در حال ذخیره تغییرات...' : 'در حال ایجاد...', true);
	var name = (document.getElementById('input-name').value || '').trim();
	if (!name || name.length > 40) {
		alert('⚠️ نام اینباند باید بین ۱ تا ۴۰ کاراکتر باشد!');
		updateSubmitBtnState(idleLabel, false);
		return;
	}
	var customPortsRaw = document.getElementById('input-custom-ports') ? document.getElementById('input-custom-ports').value : '';
	var customPortsArray = customPortsRaw.replace(/ +/g, ',').split(',').map(function(p) { return p.trim(); }).filter(function(p) { return p.length > 0; });
	var checkedPorts = Array.from(document.querySelectorAll('input[name="ports"]:checked')).map(function(cb) { return cb.value; }).concat(customPortsArray);
	if (checkedPorts.length === 0) {
		alert('⚠️ لطفا حداقل یک پورت را برای اتصال انتخاب کنید!');
		updateSubmitBtnState(idleLabel, false);
		return;
	}
	var port = Array.from(new Set(checkedPorts)).join(',');
	var tls = checkedPorts.some(function(p) { return tlsPorts.indexOf(p) !== -1; }) ? 'on' : 'off';
	var isFragEnabled = document.getElementById('input-frag-toggle').checked;
	var frag_len = isFragEnabled ? (document.getElementById('input-frag-len').value || '200-3000') : '';
	var frag_int = isFragEnabled ? (document.getElementById('input-frag-int').value || '1-2') : '';
	var userProxyMode = document.getElementById('user-proxy-mode-toggle') ? document.getElementById('user-proxy-mode-toggle').checked : false;
	var userSocks5 = null;
	if (userProxyMode && window.proxyFieldsData && window.proxyFieldsData.length > 0) {
		var cleanProxies = window.proxyFieldsData.map(function(p) { return p ? p.trim() : ''; }).filter(function(p) { return p !== ''; });
		if (cleanProxies.length === 1) userSocks5 = cleanProxies[0];
		else if (cleanProxies.length > 1) userSocks5 = JSON.stringify(cleanProxies);
	}
	var isAdv = document.getElementById('input-advanced-settings-toggle') ? document.getElementById('input-advanced-settings-toggle').checked : false;
	var val = function(id) { var el = document.getElementById(id); return (isAdv && el) ? el.value.trim() : ''; };
	var selectedProtocols = [];
	var cbV = document.getElementById('input-proto-vless');
	var cbT = document.getElementById('input-proto-trojan');
	if (!cbV || cbV.checked) selectedProtocols.push('vless');
	if (cbT && cbT.checked) selectedProtocols.push('trojan');
	if (selectedProtocols.length === 0) selectedProtocols.push('vless');
	var iataOn = userProxyMode && document.getElementById('input-user-iata-toggle') && document.getElementById('input-user-iata-toggle').checked;
	var body = {
		name: name, tls: tls, port: port, ips: document.getElementById('input-ips').value, fingerprint: document.getElementById('fingerprint-select').value,
		block_porn: document.getElementById('input-block-porn').checked ? 1 : 0, block_ads: document.getElementById('input-block-ads').checked ? 1 : 0,
		enable_direct: document.getElementById('input-enable-direct') ? (document.getElementById('input-enable-direct').checked ? 1 : 0) : 1,
		frag_len: frag_len, frag_int: frag_int,
		user_proxy_iata: iataOn ? ((document.getElementById('input-user-proxy-iata') && document.getElementById('input-user-proxy-iata').value.trim().toUpperCase()) || window.userProxyIata || null) : null,
		user_ipv6_enabled: (document.getElementById('input-user-ipv6-toggle') && document.getElementById('input-user-ipv6-toggle').checked) ? 1 : 0,
		user_socks5: userSocks5 || null,
		auto_rotate_ip: parseInt(document.getElementById('hidden-auto-rotate').value) || 0,
		rotate_time: parseInt(document.getElementById('hidden-rotate-time').value) || 0,
		ip_operator: document.getElementById('hidden-ip-operator').value || 'all',
		ip_count: parseInt(document.getElementById('hidden-ip-count').value) || 20,
		auto_rotate_user_proxy: document.getElementById('input-auto-rotate-user-proxy') ? (document.getElementById('input-auto-rotate-user-proxy').checked ? 1 : 0) : 0,
		advanced_frag: val('input-advanced-frag') || null, cipher_suites: val('input-cipher-suites') || null, tls_mask: val('input-tls-mask') || null, ech_config: val('input-ech-config') || null,
		protocols: selectedProtocols
	};
	var url = isEditMode ? '/api/inbounds/' + Number(alisEditingInboundId) : '/api/inbounds';
	var ok = await alisApi(url, isEditMode ? 'PUT' : 'POST', body);
	if (ok) {
		toggleModal(false);
		await loadUsers(true);
	}
	updateSubmitBtnState(idleLabel, false);
}
/* ---------- مودال کاربر ---------- */
window.alisRandHex = function(n) { var a = new Uint8Array(n); crypto.getRandomValues(a); return Array.prototype.map.call(a, function(b) { return ('0' + b.toString(16)).slice(-2); }).join(''); };
window.alisGenUuid = function() { if (crypto.randomUUID) return crypto.randomUUID(); var h = window.alisRandHex(16); return h.slice(0, 8) + '-' + h.slice(8, 12) + '-4' + h.slice(13, 16) + '-a' + h.slice(17, 20) + '-' + h.slice(20, 32); };
window.alisRandPass = function(n) { var chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'; var a = new Uint8Array(n); crypto.getRandomValues(a); var o = ''; for (var i = 0; i < n; i++) o += chars.charAt(a[i] % chars.length); return o; };
window.alisFillOne = function(which) {
	var el = document.getElementById(which === 'uuid' ? 'um-uuid' : (which === 'path' ? 'um-path' : 'um-password'));
	if (el) el.value = which === 'uuid' ? window.alisGenUuid() : (which === 'path' ? window.alisRandHex(8) : window.alisRandPass(14));
};
window.alisQuick = function(id, v) { var el = document.getElementById(id); if (el) el.value = v; };
window.toggleAutoResetInputs = function(on) {
	var box = document.getElementById('um-auto-reset-box');
	if (box) { box.classList.toggle('opacity-50', !on); box.classList.toggle('pointer-events-none', !on); }
};
function toggleUserInboundMode(all) {
	var l = document.getElementById('um-inb-list');
	if (l) l.classList.toggle('hidden', !!all);
}
function alisRenderInboundChecklist(selected) {
	var l = document.getElementById('um-inb-list');
	if (!l) return;
	var sel = selected || [];
	var list = window.allInbounds || [];
	if (list.length === 0) { l.innerHTML = '<p class="sm:col-span-2 text-[11px] font-bold text-red-500">هنوز اینباندی ساخته نشده.</p>'; return; }
	l.innerHTML = list.map(function(i) {
		return '<label class="flex items-center gap-2 p-2 rounded-lg border border-gray-200 dark:border-amoled-border bg-white dark:bg-slate-900 cursor-pointer"><input type="checkbox" name="um-inb" value="' + Number(i.id) + '"' + (sel.indexOf(i.id) !== -1 ? ' checked' : '') + ' style="accent-color:#7c3aed"><span class="text-[11px] font-bold text-gray-800 dark:text-zinc-200 truncate">' + alisEsc(i.name) + (i.is_active === 0 ? ' (غیرفعال)' : '') + '</span></label>';
	}).join('');
}
function openUserCreate() {
	alisEditingUser = '';
	document.getElementById('um-title').innerText = 'کاربر جدید';
	document.getElementById('um-submit').innerText = 'ایجاد کاربر';
	['um-username', 'um-note', 'um-limit', 'um-expiry', 'um-req-limit', 'um-ip-limit', 'um-auto-reset-vol', 'um-auto-reset-req'].forEach(function(id) { var el = document.getElementById(id); if (el) el.value = ''; });
	document.getElementById('um-username').disabled = false;
	document.getElementById('um-start-first').checked = false;
	document.getElementById('um-auto-reset-toggle').checked = false;
	window.toggleAutoResetInputs(false);
	document.getElementById('um-inb-all').checked = true;
	document.getElementById('um-max-inb').value = '0';
	document.getElementById('um-active').checked = true;
	alisRenderInboundChecklist([]);
	toggleUserInboundMode(true);
	window.alisFillOne('pass'); window.alisFillOne('uuid'); window.alisFillOne('path');
	var w = document.getElementById('um-warn'); if (w) w.classList.add('hidden');
	var tools = document.getElementById('um-edit-tools'); if (tools) tools.classList.add('hidden');
	setModalState('user-edit-modal', true);
}
function editUserModal(encodedUsername) {
	var username = decodeURIComponent(encodedUsername);
	var u = (window.allUsers || []).find(function(x) { return x.username === username; });
	if (!u) { alert('کاربر یافت نشد!'); return; }
	alisEditingUser = username;
	document.getElementById('um-title').innerText = 'ویرایش کاربر: ' + username;
	document.getElementById('um-submit').innerText = 'ذخیره تغییرات';
	var set = function(id, v) { var el = document.getElementById(id); if (el) el.value = (v === null || v === undefined) ? '' : v; };
	set('um-username', username);
	set('um-password', u.password || u.uuid || '');
	set('um-uuid', u.uuid || '');
	set('um-path', u.path_key || (u.uuid ? String(u.uuid).split('-')[4] : ''));
	set('um-note', u.note || '');
	set('um-limit', u.limit_gb || '');
	set('um-expiry', u.expiry_days || '');
	set('um-req-limit', u.limit_req || '');
	set('um-ip-limit', (u.ip_limit !== undefined && u.ip_limit !== null) ? u.ip_limit : (u.max_connections || ''));
	document.getElementById('um-start-first').checked = u.start_on_first_connect === 1;
	var hasAuto = Boolean((u.auto_reset_vol_days > 0) || (u.auto_reset_req_days > 0));
	document.getElementById('um-auto-reset-toggle').checked = hasAuto;
	set('um-auto-reset-vol', u.auto_reset_vol_days > 0 ? u.auto_reset_vol_days : '');
	set('um-auto-reset-req', u.auto_reset_req_days > 0 ? u.auto_reset_req_days : '');
	window.toggleAutoResetInputs(hasAuto);
	var all = u.inbound_mode === 'all';
	document.getElementById('um-inb-all').checked = all;
	alisRenderInboundChecklist(u.inbound_list || []);
	toggleUserInboundMode(all);
	set('um-max-inb', u.max_inbounds || 0);
	document.getElementById('um-active').checked = u.is_active !== 0;
	var w = document.getElementById('um-warn'); if (w) w.classList.remove('hidden');
	var tools = document.getElementById('um-edit-tools'); if (tools) tools.classList.remove('hidden');
	setModalState('user-edit-modal', true);
}
function closeUserModal() { setModalState('user-edit-modal', false); }
async function userReset(kind) {
	if (!alisEditingUser) return;
	await resetUserData(encodeURIComponent(alisEditingUser), kind);
}
async function saveUser(event) {
	event.preventDefault();
	var isEdit = !!alisEditingUser;
	var btn = document.getElementById('um-submit');
	var username = (document.getElementById('um-username').value || '').trim();
	if (!/^[a-zA-Z0-9_-]{1,32}$/.test(username)) { alert('⚠️ نام کاربری فقط می‌تونه شامل حروف انگلیسی، عدد، - و _ باشه (حداکثر ۳۲ کاراکتر)!'); return; }
	var num = function(id) { var v = (document.getElementById(id).value || '').trim(); if (v === '') return null; var n = parseFloat(v); return n < 0 ? NaN : n; };
	var limit = num('um-limit'), expiry = num('um-expiry'), reqLimit = num('um-req-limit'), ipLimit = num('um-ip-limit'), maxInb = num('um-max-inb');
	if ([limit, expiry, reqLimit, ipLimit, maxInb].some(function(x) { return x !== null && isNaN(x); })) { alert('⚠️ مقدارهای عددی نمی‌تونن منفی باشن!'); return; }
	var autoOn = document.getElementById('um-auto-reset-toggle').checked;
	var arVol = autoOn ? (parseInt(document.getElementById('um-auto-reset-vol').value) || 0) : 0;
	var arReq = autoOn ? (parseInt(document.getElementById('um-auto-reset-req').value) || 0) : 0;
	if (autoOn && arVol <= 0 && arReq <= 0) { alert('⚠️ وقتی تمدید خودکار روشنه باید حداقل یکی از دو فیلد پر بشه!'); return; }
	var all = document.getElementById('um-inb-all').checked;
	var ids = Array.from(document.querySelectorAll('input[name="um-inb"]:checked')).map(function(cb) { return parseInt(cb.value, 10); });
	var body = {
		username: username, password: (document.getElementById('um-password').value || '').trim() || undefined, uuid: (document.getElementById('um-uuid').value || '').trim() || undefined,
		path_key: (document.getElementById('um-path').value || '').trim() || undefined, note: (document.getElementById('um-note').value || '').trim(),
		limit_gb: limit, expiry_days: expiry, limit_req: reqLimit, ip_limit: ipLimit, max_inbounds: maxInb || 0,
		start_on_first_connect: document.getElementById('um-start-first').checked ? 1 : 0, auto_reset_vol_days: arVol, auto_reset_req_days: arReq,
		inbound_ids: all ? '*' : ids, is_active: document.getElementById('um-active').checked ? 1 : 0
	};
	if (btn) btn.disabled = true;
	var ok = await alisApi(isEdit ? '/api/users/' + encodeURIComponent(alisEditingUser) : '/api/users', isEdit ? 'PUT' : 'POST', body);
	if (btn) btn.disabled = false;
	if (ok) {
		closeUserModal();
		await loadUsers(true);
	}
}
async function copyUserConfigs(encodedUsername) {
	var username = decodeURIComponent(encodedUsername);
	var data = await alisApi('/api/users/' + encodeURIComponent(username) + '/links', 'GET');
	if (!data) return;
	var links = data.links || [];
	if (links.length === 0) { alert('⚠️ این کاربر هیچ کانفیگی ندارد (اینباند فعالی بهش داده نشده).'); return; }
	navigator.clipboard.writeText(links.join('\\n')).then(function() {
		alert('✅ ' + links.length + ' کانفیگ کپی شد.');
	}).catch(function() { alert('خطا در کپی کردن کانفیگ‌ها!'); });
}
/* ---------- بکاپ ---------- */
async function exportUsersBackup() {
	try {
		var res = await fetch('/api/export');
		if (!res.ok) throw new Error('export failed');
		var backup = await res.json();
		try {
			var sRes = await fetch('/api/settings/bulk');
			if (sRes.ok) backup.settings = await sRes.json();
		} catch (e) {}
		var dataStr = 'data:text/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(backup, null, 2));
		var a = document.createElement('a');
		var now = new Date();
		var pad = function(x) { return String(x).padStart(2, '0'); };
		a.setAttribute('href', dataStr);
		a.setAttribute('download', 'alis_backup_' + window.location.hostname + '_' + now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate()) + '_' + pad(now.getHours()) + '-' + pad(now.getMinutes()) + '.json');
		document.body.appendChild(a);
		a.click();
		a.remove();
	} catch (err) {
		alert('❌ خطا در دریافت اطلاعات برای بک‌آپ.');
	}
}
function triggerImportBackup() {
	document.getElementById('backup-file-input').click();
}
async function importUsersBackup(event) {
	var file = event.target.files[0];
	if (!file) return;
	var reader = new FileReader();
	reader.onload = async function(e) {
		try {
			var parsed = JSON.parse(e.target.result);
			var payload = Array.isArray(parsed) ? { users: parsed } : { inbounds: parsed.inbounds || [], users: parsed.users || [] };
			var settings = (!Array.isArray(parsed) && parsed.settings) ? parsed.settings : null;
			if (!Array.isArray(payload.users) || (payload.users.length === 0 && (payload.inbounds || []).length === 0)) {
				alert('⚠️ فایل بک‌آپ معتبر نیست یا خالیه!');
				return;
			}
			if (!(await customConfirm('بک‌آپ شامل ' + (payload.inbounds || []).length + ' اینباند و ' + payload.users.length + ' کاربر است. کاربرهایی که نام تکراری دارن نادیده گرفته می‌شن. ادامه بدم؟'))) return;
			var res = await alisApi('/api/import', 'POST', payload);
			if (!res) return;
			if (settings && await customConfirm('⚙️ فایل بک‌آپ شامل تنظیمات پنل هم هست. تنظیمات هم بازیابی بشه؟')) {
				try { await fetch('/api/settings/bulk', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ settings: settings }) }); } catch (err) {}
			}
			alert('✅ ' + res.inbounds + ' اینباند و ' + res.users + ' کاربر بازیابی شد' + (res.skipped ? ' (' + res.skipped + ' مورد رد شد)' : '') + '.');
			setTimeout(function() { window.location.reload(); }, 1200);
		} catch (err) {
			alert('❌ خطا در خواندن یا پردازش فایل پشتیبان!');
		} finally {
			event.target.value = '';
		}
	};
	reader.readAsText(file);
}

		
		const themeToggleBtn = document.getElementById('theme-toggle');
		themeToggleBtn.addEventListener('click', () => {
			if (document.documentElement.classList.contains('dark')) {
				document.documentElement.classList.remove('dark');
				localStorage.setItem('color-theme', 'light');
			} else {
				document.documentElement.classList.add('dark');
				localStorage.setItem('color-theme', 'dark');
			}
		});
		const grayscaleToggleBtn = document.getElementById('grayscale-toggle');
		if (grayscaleToggleBtn) {
			grayscaleToggleBtn.addEventListener('click', () => {
				if (document.documentElement.classList.contains('grayscale-active')) {
					document.documentElement.classList.remove('grayscale-active');
					localStorage.setItem('grayscale-theme', 'false');
				} else {
					document.documentElement.classList.add('grayscale-active');
					localStorage.setItem('grayscale-theme', 'true');
				}
			});
		}
		async function handleCoreAction(actionType, token = null) {
			window.pendingCoreAction = actionType;
			const isUpdate = actionType === 'update';
			if (!isUpdate && !await customConfirm('آیا از ری استارت پـنـل مطمئن هستید؟ کاربران شما لحظه ای قطع خواهند شد.')) return;
			if (isUpdate && !token) toggleUpdateModal(false);
			const btn = isUpdate ? document.getElementById('update-toggle') : document.querySelector('button[title="ری استارت پـنـل"]');
			if (btn) {
				btn.disabled = true;
				if (!isUpdate) btn.classList.add('animate-pulse');
			}
			if (isUpdate && !token) alert('در حال دریافت و اعمال آپدیت... لطفاً چند ثانیه صبر کنید.');
			try {
				const reqBody = token ? JSON.stringify({ cf_token: token }) : "{}";
				const res = await fetch(isUpdate ? '/api/update-panel' : '/api/restart-core', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: isUpdate ? reqBody : undefined
				});
				const data = await res.json();
				if (res.status === 400 && data.error === "TOKEN_REQUIRED") {
					toggleTokenModal(true);
					if (btn) {
						btn.disabled = false;
						if (!isUpdate) btn.classList.remove('animate-pulse');
					}
					return;
				}
				if (res.ok && data.success) {
					if (isUpdate) {
						const successModal = document.getElementById('update-success-modal');
						const successCard = successModal.querySelector('div');
						successModal.classList.remove('opacity-0', 'pointer-events-none');
						successModal.classList.add('opacity-100', 'pointer-events-auto');
						successCard.classList.remove('opacity-0', 'scale-95');
						successCard.classList.add('opacity-100', 'scale-100');
						setTimeout(() => {
							sessionStorage.setItem('zeus_last_update', Date.now());
							window.location.href = window.location.pathname + '?t=' + Date.now();
						}, 10000);
					} else {
						alert('پـنـل ری استارت شد صفحه رفرش می شود.');
						window.location.href = window.location.pathname + '?t=' + Date.now();
					}
				} else {
					alert(isUpdate ? 'خطا در بروزرسانی. لطفاً با استفاده از " ربات" اقدام کنید.' : 'خطا در ری‌استارت پـنـل: ' + (data.error || 'ناشناخته'));
					if (btn) {
						btn.disabled = false;
						if (!isUpdate) btn.classList.remove('animate-pulse');
					}
				}
			} catch (err) {
				alert(isUpdate ? 'خطا در ارتباط با سرور. لطفاً از گزینه آپدیت دستی استفاده کنید.' : 'خطا در ارتباط با سرور.');
				if (btn) {
					btn.disabled = false;
					if (!isUpdate) btn.classList.remove('animate-pulse');
				}
			}
		}
		async function restartCore() {
			await handleCoreAction('restart');
		}
		
		function renderUsersUI(data) {
			try {
				const users = data.users || [];
				window.allUsers = users;
				const serverTime = data.serverTime || Date.now();
				window.lastServerTime = serverTime;
				const totalUsersCount = users.length;
				const activeUsersCount = users.reduce((sum, u) => sum + (u.online_count || 0), 0);
				const totalGbUsage = users.reduce((sum, u) => sum + (u.lifetime_used_gb || u.used_gb || 0), 0);
				document.getElementById('stat-total-users').innerText = totalUsersCount;
				document.getElementById('stat-active-users').innerText = activeUsersCount;
				document.getElementById('stat-total-usage').innerText = totalGbUsage < 1 ? (totalGbUsage * 1024).toFixed(0) + ' MB' : totalGbUsage.toFixed(2) + ' GB';
				const d1Reads = data.d1Reads || 0;
				const d1Writes = data.d1Writes || 0;
				const d1WritesEl = document.getElementById('stat-d1-writes');
				if (d1WritesEl) d1WritesEl.innerText = d1Writes >= 1000 ? (d1Writes / 1000).toFixed(1) + 'k' : d1Writes;
				const d1ReadsEl = document.getElementById('stat-d1-reads');
				if (d1ReadsEl) d1ReadsEl.innerText = d1Reads >= 1000000 ? (d1Reads / 1000000).toFixed(2) + 'M' : (d1Reads >= 1000 ? (d1Reads / 1000).toFixed(1) + 'k' : d1Reads);
				const cfRequests = data.cfRequestsToday || 0;
				const reqCard = document.getElementById('card-cf-requests');
				const warningBtn = document.getElementById('cf-warning-btn');
				if (cfRequests >= 90000) {
					if (reqCard) {
						reqCard.className = "bg-red-50 dark:bg-red-950/20 border border-red-500 rounded-md p-2.5 shadow-[0_0_15px_rgba(239,68,68,0.4)] flex flex-col justify-center gap-1 hover:shadow-md transition duration-300 relative overflow-hidden group min-h-[64px] animate-pulse";
					}
					if (warningBtn) {
						warningBtn.classList.remove('hidden');
					}
					if (!window.hasShownUsageWarning) {
						openUsageWarning();
						window.hasShownUsageWarning = true;
					}
				} else {
					if (reqCard) {
						reqCard.className = "bg-white dark:bg-amoled-card border border-gray-200 dark:border-amoled-border rounded-md p-2.5 shadow-sm flex flex-col justify-center gap-1 hover:shadow-md hover:border-orange-400 dark:hover:border-orange-500/50 transition duration-300 relative overflow-hidden group min-h-[64px]";
					}
					if (warningBtn) {
						warningBtn.classList.add('hidden');
					}
				}
				const cfTotal = data.cfRequestsTotal || 0;
				document.getElementById('stat-cf-requests').innerText = cfRequests >= 1000 ? (cfRequests / 1000).toFixed(1) + 'k' : cfRequests;
				document.getElementById('stat-cf-total').innerText = cfTotal >= 1000000 ? (cfTotal / 1000000).toFixed(2) + 'M' : (cfTotal >= 1000 ? (cfTotal / 1000).toFixed(1) + 'k' : cfTotal);
				const progressPercent = Math.min((cfRequests / 100000) * 100, 100);
				document.getElementById('stat-cf-progress').style.width = progressPercent + '%';
				renderAll();
			} catch (err) {
				document.getElementById('loading-state').innerHTML = '<span class="text-red-500">خطا در پردازش اطلاعات کاربران</span>';
			}
		}
		
		
		async function resetUserData(encodedUsername, actionType) {
			const username = decodeURIComponent(encodedUsername);
			let actionName = '';
			if (actionType === 'volume') actionName = 'حجم';
			else if (actionType === 'req') actionName = 'ریکوئست';
			else if (actionType === 'time') actionName = 'زمان';
			else if (actionType === 'sub_token') actionName = 'ساب‌لینک';
			if (await customConfirm('آیا از ریست کردن ' + actionName + ' کاربر ' + username + ' مطمئن هستید؟')) {
				try {
					const response = await fetch('/api/users/' + encodeURIComponent(username), {
						method: 'PUT',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify({ reset_action: actionType })
					});
					if (response.ok) {
						alert('عملیات با موفقیت انجام شد.');
						await loadUsers(true);
					} else {
						const errData = await response.json();
						alert('خطا: ' + (errData.error || 'عملیات ناموفق بود'));
					}
				} catch (err) {
					alert('خطا در برقراری ارتباط با سرور');
				}
			}
		}
		async function toggleUserStatus(encodedUsername) {
			const username = decodeURIComponent(encodedUsername);
			try {
				const response = await fetch('/api/users/' + encodeURIComponent(username), {
					method: 'PUT',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ toggle_only: true })
				});
				if (response.ok) {
					await loadUsers(true);
				} else {
					const errData = await response.json();
					alert('خطا: ' + (errData.error || 'عملیات ناموفق بود'));
				}
			} catch (err) {
				alert('خطا در برقراری ارتباط با سرور');
			}
		}
		
window.activeProxyIndex = 0;
window.proxyFieldsData = [""];
window.userProxyIata = null;
window.updateUserIataPreview = function() {
	const input = document.getElementById('input-user-proxy-iata');
	const preview = document.getElementById('user-iata-flag-preview');
	if (!preview) return;
	const code = (input && input.value ? input.value : (window.userProxyIata || '')).trim().toUpperCase();
	if (code && /^[A-Z]{2}$/.test(code) && typeof getFlagEmoji === 'function') {
		preview.innerText = getFlagEmoji(code);
	} else {
		preview.innerText = '🌐';
	}
};
window.renderProxyFieldsUI = function() {
	const wrapper = document.getElementById("proxies-fields-wrapper");
	const addBtn = document.getElementById("add-proxy-field-btn");
	if (!wrapper) return;
	wrapper.innerHTML = "";
	window.proxyFieldsData.forEach((val, idx) => {
		const isFocused = idx === window.activeProxyIndex;
		const borderClass = isFocused ? "ring-2 ring-blue-500 border-blue-500" : "border-gray-200 dark:border-amoled-border";
		const row = document.createElement("div");
		row.className = "flex flex-col gap-0.5 w-full";
		const proxyStr = (val || "").trim();
		const pingObj = proxyStr ? (window.proxyPingMap && window.proxyPingMap[proxyStr]) : null;
		const pingClass = pingObj ? pingObj.className : "text-[10px] font-bold text-center empty:hidden min-h-[0px] transition-colors";
		const pingText = pingObj ? pingObj.text : "";
		let inputRow = '<div class="flex items-center gap-1 w-full">' +
			'<button type="button" onclick="swapProxyFieldUI(' + idx + ')" class="w-7 h-7 flex-shrink-0 bg-transparent border-2 border-green-500 text-green-600 dark:text-green-500 hover:bg-green-50 dark:hover:bg-green-900/20 rounded flex items-center justify-center font-bold text-xs shadow-sm transition-all" title="جا به جایی پروکسی"><svg id="swap-icon-' + idx + '" class="w-3.5 h-3.5 transition-transform duration-300" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 7h12m0 0l-4-4m4 4l-4 4m0 6H4m0 0l4 4m-4-4l4-4"></path></svg></button>' +
			'<input type="text" value="' + (val || "") + '" onfocus="setActiveProxyField(' + idx + ')" onclick="setActiveProxyField(' + idx + ')" oninput="updateProxyFieldData(' + idx + ', this.value)" placeholder="socks5:// یا http:// (کشور ' + (idx + 1) + ')" dir="ltr" class="flex-1 px-2 py-1.5 bg-gray-50 dark:bg-slate-900 border ' + borderClass + ' rounded text-xs font-mono focus:outline-none text-gray-800 dark:text-zinc-100 transition">';
		if (idx > 0) {
			inputRow += '<button type="button" onclick="removeProxyFieldUI(' + idx + ')" class="w-7 h-7 flex-shrink-0 bg-transparent border-2 border-red-500 text-red-600 dark:text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20 rounded flex items-center justify-center font-bold text-xs shadow-sm" title="حذف"><svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"></path></svg></button>';
		}
		inputRow += '</div><span id="proxy-ping-label-' + idx + '" class="' + pingClass + '">' + pingText + '</span>';
		row.innerHTML = inputRow;
		wrapper.appendChild(row);
	});
	if (addBtn) {
		addBtn.style.display = window.proxyFieldsData.length >= 5 ? "none" : "flex";
	}
};
window.setActiveProxyField = function(idx) {
	if (window.activeProxyIndex === idx) return;
	window.activeProxyIndex = idx;
	const wrapper = document.getElementById("proxies-fields-wrapper");
	if (wrapper) {
		const inputs = wrapper.querySelectorAll("input[type='text']");
		inputs.forEach((inp, i) => {
			if (i === idx) {
				inp.classList.remove("border-gray-200", "dark:border-amoled-border");
				inp.classList.add("ring-2", "ring-blue-500", "border-blue-500");
			} else {
				inp.classList.remove("ring-2", "ring-blue-500", "border-blue-500");
				inp.classList.add("border-gray-200", "dark:border-amoled-border");
			}
		});
	}
};
window.updateProxyFieldData = function(idx, val) {
	window.proxyFieldsData[idx] = val;
	const span = document.getElementById('proxy-ping-label-' + idx);
	if (span) {
		span.innerText = '';
		span.className = 'text-[10px] font-bold text-center empty:hidden transition-colors';
	}
};
window.addProxyFieldUI = function() {
	if (window.proxyFieldsData.length < 5) {
		window.proxyFieldsData.push("");
		window.activeProxyIndex = window.proxyFieldsData.length - 1;
		window.renderProxyFieldsUI();
		setTimeout(() => {
			const wrapper = document.getElementById("proxies-fields-wrapper");
			if (wrapper) {
				const inputs = wrapper.querySelectorAll("input[type='text']");
				if (inputs[window.activeProxyIndex]) inputs[window.activeProxyIndex].focus();
			}
		}, 10);
	}
};
window.removeProxyFieldUI = function(idx) {
	if (window.proxyFieldsData.length > 1) {
		window.proxyFieldsData.splice(idx, 1);
		if (window.activeProxyIndex >= window.proxyFieldsData.length) {
			window.activeProxyIndex = window.proxyFieldsData.length - 1;
		}
		window.renderProxyFieldsUI();
	}
};
window.swapProxyFieldUI = async function(idx) {
	const currentProxy = (window.proxyFieldsData[idx] || "").trim();
	if (!currentProxy) {
		alert("⚠️ ابتدا یک پروکسی در این فیلد وارد کنید!");
		return;
	}
	const icon = document.getElementById('swap-icon-' + idx);
	if (icon) icon.classList.add('animate-spin');
	
	let countryCode = "UN";
	try {
		const controller = new AbortController();
		const timeoutId = setTimeout(() => controller.abort(), 2000);
		const res = await fetch('/api/test-proxy', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ proxy: currentProxy }),
			signal: controller.signal
		});
		clearTimeout(timeoutId);
		const data = await res.json();
		if (res.ok && data.success && data.country && data.country !== "UN") {
			countryCode = data.country.toUpperCase();
		}
	} catch(e) {}
	let candidateProxies = [];
	let isRandomFallback = false;
	if (countryCode !== "UN") {
		try {
			const resVip = await fetchWithFallbackUIVIP('proxy_vip/' + countryCode + '.txt?t=' + Date.now());
			if (resVip.ok) {
				const text = await resVip.text();
				const lines = text.split('\\n').map(l => l.trim()).filter(l => l.length > 5);
				candidateProxies = candidateProxies.concat(lines);
			}
		} catch(e) {}
	}
	if (candidateProxies.length <= 1 || countryCode === "UN") {
		isRandomFallback = true;
		let fallbackCountries = ["DE", "US", "GB", "NL", "FR", "TR"];
		try {
			const resVipList = await fetchWithFallbackUIVIP('vip-list?t=' + Date.now());
			if (resVipList.ok) {
				const files = await resVipList.json();
				const parsed = files.filter(f => f && f.name && f.name.endsWith('.txt')).map(f => f.name.replace('.txt', '').toUpperCase());
				if (parsed.length > 0) fallbackCountries = parsed;
			}
		} catch(e) {}
		const randomCountry = fallbackCountries[Math.floor(Math.random() * fallbackCountries.length)];
		try {
			const resVip = await fetchWithFallbackUIVIP('proxy_vip/' + randomCountry + '.txt?t=' + Date.now());
			if (resVip.ok) {
				const text = await resVip.text();
				const lines = text.split('\\n').map(l => l.trim()).filter(l => l.length > 5);
				candidateProxies = candidateProxies.concat(lines);
			}
		} catch(e) {}
	}
	candidateProxies = [...new Set(candidateProxies)];
	const alternatives = candidateProxies.filter(p => p !== currentProxy);
	if (alternatives.length > 0) {
		const newProxy = alternatives[Math.floor(Math.random() * alternatives.length)];
		window.proxyFieldsData[idx] = newProxy;
		if (countryCode !== "UN" && !isRandomFallback) {
			showToast('✅ پروکسی اختصاصی (VIP) از کشور ' + countryCode + ' جایگزین شد.');
		} else {
			showToast('✅ یک پروکسی اختصاصی (VIP) سالم به صورت رندوم جایگزین شد.');
		}
		if (countryCode && countryCode !== "UN") {
			window.userProxyIata = countryCode;
			const iataInput = document.getElementById('input-user-proxy-iata');
			if (iataInput) iataInput.value = countryCode;
			if (typeof window.updateUserIataPreview === 'function') window.updateUserIataPreview();
		}
	} else {
		window.proxyFieldsData[idx] = currentProxy;
		showToast('⚠️ هیچ پروکسی اختصاصی جایگزینی در مخزن VIP یافت نشد!');
	}
	if (typeof window.renderProxyFieldsUI === 'function') window.renderProxyFieldsUI();
	testUserSocksProxy();
};
function setModalState(modalId, show) {
			const modal = document.getElementById(modalId);
			if (!modal) return;
			const card = modal.querySelector('div');
			if (show) {
				modal.classList.remove('opacity-0', 'pointer-events-none');
				modal.classList.add('opacity-100', 'pointer-events-auto');
				card.classList.remove('opacity-0', 'scale-95');
				card.classList.add('opacity-100', 'scale-100');
			} else {
				modal.classList.remove('opacity-100', 'pointer-events-auto');
				modal.classList.add('opacity-0', 'pointer-events-none');
				card.classList.remove('opacity-100', 'scale-100');
				card.classList.add('opacity-0', 'scale-95');
			}
		}
function toggleInfoModal(show) {
	const modal = document.getElementById('info-modal');
	if (!modal) return;
	const innerBox = modal.querySelector('div');
	
	if (show) {
		modal.classList.remove('opacity-0', 'pointer-events-none');
		if (innerBox) innerBox.classList.remove('opacity-0', 'scale-95');
	} else {
		modal.classList.add('opacity-0', 'pointer-events-none');
		if (innerBox) innerBox.classList.add('opacity-0', 'scale-95');
	}
}

window.deferredPwaPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
	e.preventDefault();
	window.deferredPwaPrompt = e;
});
window.addEventListener('appinstalled', () => {
	window.deferredPwaPrompt = null;
	showToast('✅ اپلیکیشن آلیس با موفقیت روی دستگاه شما نصب شد!');
});
function isIosDevice() {
	return /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}
function isPwaStandalone() {
	return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
}
function togglePwaModal(show) {
	setModalState('pwa-install-modal', show);
}
function getBrowserAndOsInfo() {
	const ua = navigator.userAgent;
	const isOpera = ua.includes('OPR') || ua.includes('Opera') || ua.includes('OPT/');
	const isEdge = ua.includes('Edg');
	const isChrome = ua.includes('Chrome') && !isEdge && !isOpera;
	const isFirefox = ua.includes('Firefox');
	const isSafari = ua.includes('Safari') && !isChrome && !isEdge && !isOpera;
	const isAndroid = /Android/i.test(ua);
	const isIos = isIosDevice();
	return { isOpera, isEdge, isChrome, isFirefox, isSafari, isAndroid, isIos };
}
function renderInstallGuide() {
	const info = getBrowserAndOsInfo();
	const list = document.getElementById('pwa-instructions-list');
	const title = document.getElementById('pwa-modal-title');
	if (!list) return;
	list.innerHTML = '';
	if (info.isIos) {
		if (title) title.innerText = 'نصب روی آیفون / iOS';
		list.innerHTML = '<div class="flex items-start gap-2.5 p-2.5 bg-blue-50/50 dark:bg-blue-950/20 rounded-lg border border-blue-200/50 dark:border-blue-900/30">' +
			'<span class="w-5 h-5 rounded-full bg-blue-500 text-white flex items-center justify-center font-black text-[10px] flex-shrink-0 mt-0.5">۱</span>' +
			'<span>در نوار پایین سافاری، دکمه <b>اشتراک‌گذاری (Share 📤)</b> را لمس کنید.</span>' +
		'</div>' +
		'<div class="flex items-start gap-2.5 p-2.5 bg-blue-50/50 dark:bg-blue-950/20 rounded-lg border border-blue-200/50 dark:border-blue-900/30">' +
			'<span class="w-5 h-5 rounded-full bg-blue-500 text-white flex items-center justify-center font-black text-[10px] flex-shrink-0 mt-0.5">۲</span>' +
			'<span>گزینه <b>«Add to Home Screen» (افزودن به صفحه اصلی ➕)</b> را انتخاب کنید.</span>' +
		'</div>' +
		'<div class="flex items-start gap-2.5 p-2.5 bg-blue-50/50 dark:bg-blue-950/20 rounded-lg border border-blue-200/50 dark:border-blue-900/30">' +
			'<span class="w-5 h-5 rounded-full bg-blue-500 text-white flex items-center justify-center font-black text-[10px] flex-shrink-0 mt-0.5">۳</span>' +
			'<span>در گوشه بالا دکمه <b>«Add» (افزودن)</b> را بزنید تا آیکون برنامه ایجاد شود.</span>' +
		'</div>';
	} else if (info.isOpera) {
		if (title) title.innerText = 'نصب در مرورگر اپرا (Opera)';
		if (info.isAndroid) {
			list.innerHTML = '<div class="flex items-start gap-2.5 p-2.5 bg-red-50/50 dark:bg-red-950/20 rounded-lg border border-red-200/50 dark:border-red-900/30">' +
				'<span class="w-5 h-5 rounded-full bg-red-500 text-white flex items-center justify-center font-black text-[10px] flex-shrink-0 mt-0.5">۱</span>' +
				'<span>در نوار پایین اپرا، روی منوی <b>سه نقطه (⋮) یا لوگوی اپرا</b> کلیک کنید.</span>' +
			'</div>' +
			'<div class="flex items-start gap-2.5 p-2.5 bg-red-50/50 dark:bg-red-950/20 rounded-lg border border-red-200/50 dark:border-red-900/30">' +
				'<span class="w-5 h-5 rounded-full bg-red-500 text-white flex items-center justify-center font-black text-[10px] flex-shrink-0 mt-0.5">۲</span>' +
				'<span>گزینه <b>«صفحه اصلی» (Home screen)</b> یا <b>«نصب برنامه»</b> را انتخاب کنید.</span>' +
			'</div>';
		} else {
			list.innerHTML = '<div class="flex items-start gap-2.5 p-2.5 bg-red-50/50 dark:bg-red-950/20 rounded-lg border border-red-200/50 dark:border-red-900/30">' +
				'<span class="w-5 h-5 rounded-full bg-red-500 text-white flex items-center justify-center font-black text-[10px] flex-shrink-0 mt-0.5">۱</span>' +
				'<span>در نوار آدرس بالای اپرا (سمت راست آدرس)، روی آیکون <b>📥 (نصب)</b> کلیک کنید.</span>' +
			'</div>' +
			'<div class="flex items-start gap-2.5 p-2.5 bg-red-50/50 dark:bg-red-950/20 rounded-lg border border-red-200/50 dark:border-red-900/30">' +
				'<span class="w-5 h-5 rounded-full bg-red-500 text-white flex items-center justify-center font-black text-[10px] flex-shrink-0 mt-0.5">۲</span>' +
				'<span>یا روی منوی تنظیمات سریع (Easy Setup) یا منوی سه نقطه کلیک کرده و گزینه <b>Install</b> را انتخاب کنید.</span>' +
			'</div>';
		}
	} else if (info.isAndroid) {
		if (title) title.innerText = 'نصب روی گوشی اندروید';
		list.innerHTML = '<div class="flex items-start gap-2.5 p-2.5 bg-green-50/50 dark:bg-green-950/20 rounded-lg border border-green-200/50 dark:border-green-900/30">' +
			'<span class="w-5 h-5 rounded-full bg-green-600 text-white flex items-center justify-center font-black text-[10px] flex-shrink-0 mt-0.5">۱</span>' +
			'<span>روی منوی <b>سه نقطه (⋮)</b> در بالای مرورگر کلیک کنید.</span>' +
		'</div>' +
		'<div class="flex items-start gap-2.5 p-2.5 bg-green-50/50 dark:bg-green-950/20 rounded-lg border border-green-200/50 dark:border-green-900/30">' +
			'<span class="w-5 h-5 rounded-full bg-green-600 text-white flex items-center justify-center font-black text-[10px] flex-shrink-0 mt-0.5">۲</span>' +
			'<span>گزینه <b>«نصب برنامه» (Install app)</b> یا <b>«افزودن به صفحه اصلی»</b> را انتخاب کنید.</span>' +
		'</div>';
	} else {
		if (title) title.innerText = 'نصب در مرورگر دسکتاپ';
		list.innerHTML = '<div class="flex items-start gap-2.5 p-2.5 bg-blue-50/50 dark:bg-blue-950/20 rounded-lg border border-blue-200/50 dark:border-blue-900/30">' +
			'<span class="w-2 h-2 rounded-full bg-blue-500 flex-shrink-0 mt-1.5"></span>' +
			'<span>در نوار آدرس بالای مرورگر، روی آیکون <b>نصب برنامه (🖥️ یا ➕)</b> کلیک کنید.</span>' +
		'</div>' +
		'<div class="flex items-start gap-2.5 p-2.5 bg-blue-50/50 dark:bg-blue-950/20 rounded-lg border border-blue-200/50 dark:border-blue-900/30">' +
			'<span class="w-2 h-2 rounded-full bg-blue-500 flex-shrink-0 mt-1.5"></span>' +
			'<span><b>یا</b> از منوی سه نقطه (⋮) گزینه <b>«Install Alis Panel»</b> را انتخاب نمایید.</span>' +
		'</div>';
	}
}
async function triggerPwaInstall() {
	if (isPwaStandalone()) {
		showToast('✅ اپلیکیشن هم‌اکنون روی دستگاه شما نصب است و در حال اجرا می‌باشد.');
		return;
	}
	if (window.deferredPwaPrompt) {
		try {
			window.deferredPwaPrompt.prompt();
			const choice = await window.deferredPwaPrompt.userChoice;
			if (choice.outcome === 'accepted') {
				showToast('✅ در حال نصب اپلیکیشن...');
			}
			window.deferredPwaPrompt = null;
			return;
		} catch (err) {}
	}
	renderInstallGuide();
	togglePwaModal(true);
}
if ('serviceWorker' in navigator) {
	try {
		navigator.serviceWorker.register('/sw.js').catch(() => {});
	} catch(e) {}
}

function downloadAlisSource() {
	const targetUrl = "https://raw.githubusercontent.com/Alireza58310/old-new/refs/heads/main/bezan/zeus/thisone.js";
	
	fetch(targetUrl)
		.then(response => {
			if (!response.ok) throw new Error('Network response was not ok');
			return response.text();
		})
		.then(text => {
			const blob = new Blob([text], { type: 'application/javascript' });
			const downloadUrl = URL.createObjectURL(blob);
			const hiddenLink = document.createElement('a');
			hiddenLink.href = downloadUrl;
			hiddenLink.download = 'Alis-Source.js';
			document.body.appendChild(hiddenLink);
			hiddenLink.click();
			document.body.removeChild(hiddenLink);
			setTimeout(() => URL.revokeObjectURL(downloadUrl), 100);
		})
		.catch(error => {
			alert('❌ خطا در دانلود سورس‌کد!');
		});
}
		function closeUsageWarning() { setModalState('usage-warning-modal', false); }
		function openUsageWarning() { setModalState('usage-warning-modal', true); }
		
		
		
		
		
	async function checkGlobalMessage() {
		return; // غیرفعال شد: پیام همگانی (درخواست ستاره در گیت‌هاب) دیگر نمایش داده نمی‌شود
		try {
			const res = await fetchWithFallbackUI('message.txt?t=' + Date.now());
			if (!res || !res.ok) return;
			const text = await res.text();
			const lines = text.split('\\n');
			if (lines.length < 2) return;
			const firstLine = lines[0].trim();
			if (!firstLine.startsWith('VERSION=')) return;
			const version = firstLine.split('=')[1].trim();
			const content = lines.slice(1).join('\\n').trim();
			if (window.alis_global_msg_version !== version) {
				document.getElementById('global-message-content').innerHTML = content;
				setModalState('global-message-modal', true);
				document.getElementById('global-message-close-btn').onclick = function() {
					setModalState('global-message-modal', false);
					window.alis_global_msg_version = version;
				};
			}
		} catch (err) {}
	}
		
		
		
		
		
		function copySubLink(encodedUsername) {
			const username = decodeURIComponent(encodedUsername);
			navigator.clipboard.writeText(getSubLink(username)).then(() => {
				alert('✅ لینک ساب متنی با موفقیت کپی شد!');
			}).catch(() => {
				alert('خطا در کپی کردن لینک ساب!');
			});
		}
		function copySingboxLink(encodedUsername) {
			const username = decodeURIComponent(encodedUsername);
			navigator.clipboard.writeText(getSingboxLink(username)).then(() => {
				alert('✅ لینک ساب Sing-box با موفقیت کپی شد!');
			}).catch(() => {
				alert('خطا در کپی کردن لینک ساب Sing-box!');
			});
		}
		function toggleQrModal(show, text) {
			const container = document.getElementById('qrcode-container');
			if (show) {
				container.innerHTML = '';
				const isDark = document.documentElement.classList.contains('dark');
				const qrCode = new QRCodeStyling({
					width: 220,
					height: 220,
					data: text,
					margin: 5,
					qrOptions: { errorCorrectionLevel: 'M' },
					dotsOptions: {
						color: isDark ? "#bfdbfe" : "#1e3a8a",
						type: "rounded"
					},
					backgroundOptions: {
						color: isDark ? "#0f172a" : "#ffffff"
					},
					cornersSquareOptions: {
						color: isDark ? "#60a5fa" : "#1e40af",
						type: "extra-rounded"
					},
					cornersDotOptions: {
						color: isDark ? "#60a5fa" : "#1d4ed8",
						type: "dot"
					}
				});
				qrCode.append(container);
			}
			setModalState('qr-modal', show);
		}
		function downloadQrCode() {
			const container = document.getElementById('qrcode-container');
			if (!container) return;
			const canvas = container.querySelector('canvas');
			const img = container.querySelector('img');
			let dataUrl = '';
			if (canvas) {
				dataUrl = canvas.toDataURL("image/png");
			} else if (img && img.src) {
				dataUrl = img.src;
			}
			if (!dataUrl) {
				alert('⚠️ تصویر QR برای دانلود یافت نشد!');
				return;
			}
			const downloadAnchor = document.createElement('a');
			downloadAnchor.href = dataUrl;
			downloadAnchor.download = "alis_qrcode_" + Date.now() + ".png";
			document.body.appendChild(downloadAnchor);
			downloadAnchor.click();
			downloadAnchor.remove();
		}
		function showSubQr(encodedUsername) {
			const username = decodeURIComponent(encodedUsername);
			const link = getSubLink(username);
			toggleQrModal(true, link);
		}
		function showSingboxQr(encodedUsername) {
			const username = decodeURIComponent(encodedUsername);
			const link = getSingboxLink(username);
			toggleQrModal(true, link);
		}
		function copyStatusLink(encodedUsername) {
			const username = decodeURIComponent(encodedUsername);
			navigator.clipboard.writeText(getStatusLink(username)).then(() => {
				alert('✅ لینک صفحه وضعیت با موفقیت کپی شد!');
			}).catch(() => {
				alert('خطا در کپی کردن لینک صفحه وضعیت!');
			});
		}
		

		async function deleteUser(encodedUsername) {
			const username = decodeURIComponent(encodedUsername);
			if (await customConfirm('آیا از حذف کاربر ' + username + ' مطمئن هستید؟')) {
				try {
					const response = await fetch('/api/users/' + encodeURIComponent(username), { method: 'DELETE' });
					if (response.ok) {
						alert('✅ کاربر با موفقیت حذف شد.');
						await loadUsers(true);
					} else {
						const errData = await response.json();
						alert('خطا: ' + (errData.error || 'عملیات ناموفق بود'));
					}
				} catch (err) {
					alert('خطا در برقراری ارتباط با سرور');
				}
			}
		}
		/* پرچم‌ها به‌صورت SVG نمایش داده می‌شوند تا روی ویندوز (که فونت پرچم ندارد) هم درست دیده شوند. */
		function getFlagEmoji(countryCode) {
			if (!countryCode) return '<span class="alis-flag-globe">🌐</span>';
			const cc = String(countryCode).toLowerCase().replace(/[^a-z]/g, '');
			if (cc.length !== 2) return '<span class="alis-flag-globe">🌐</span>';
			return '<span class="fi fi-' + cc + ' alis-flag" title="' + cc.toUpperCase() + '"></span>';
		}
		/* نسخه متنی (emoji) برای استفاده داخل URL/remark لینک VLESS - کلاینت‌های v2ray HTML رندر نمی‌کنند */
		function getFlagEmojiText(countryCode) {
			if (!countryCode) return '🌐';
			const cc = String(countryCode).toUpperCase().replace(/[^A-Z]/g, '');
			if (cc.length !== 2) return '🌐';
			try {
				return String.fromCodePoint(...cc.split('').map(char => 127397 + char.charCodeAt(0)));
			} catch (e) {
				return '🌐';
			}
		}
		/* نام فارسی کشور از روی کد دو حرفی؛ داخل <option> فقط متن ساده (نه SVG) قابل نمایشه */
		function getCountryDisplayName(countryCode) {
			if (!countryCode) return '';
			const cc = String(countryCode).toUpperCase().replace(/[^A-Z]/g, '');
			if (cc.length !== 2) return String(countryCode).toUpperCase();
			try {
				if (typeof Intl !== 'undefined' && Intl.DisplayNames) {
					const dn = new Intl.DisplayNames(['fa'], { type: 'region' });
					const name = dn.of(cc);
					if (name && name.toUpperCase() !== cc) return name;
				}
			} catch (e) {}
			return cc;
		}
		/* نام انگلیسی کشور از روی کد دو حرفی؛ برای چیدمان a تا z و نمایش قبل از نام فارسی */
		function getCountryDisplayNameEn(countryCode) {
			if (!countryCode) return '';
			const cc = String(countryCode).toUpperCase().replace(/[^A-Z]/g, '');
			if (cc.length !== 2) return String(countryCode).toUpperCase();
			try {
				if (typeof Intl !== 'undefined' && Intl.DisplayNames) {
					const dn = new Intl.DisplayNames(['en'], { type: 'region' });
					const name = dn.of(cc);
					if (name && name.toUpperCase() !== cc) return name;
				}
			} catch (e) {}
			return cc;
		}
/* --- بخش ثابت کردن کشور/آی‌پی پنل (Cloudflare) --- */
window._globalLocationsList = window._globalLocationsList || [];
function renderGlobalLocationsUI(locations, activeIata) {
	const select = document.getElementById('location-select');
	if (!select) return;
	const sorted = locations.slice().sort((a, b) => getCountryDisplayNameEn(a.cca2).localeCompare(getCountryDisplayNameEn(b.cca2)));
	let html = '<option value="">🌐 پیش‌فرض (لوکیشن خودکار)</option>';
	sorted.forEach(loc => {
		if (loc.iata && loc.city) {
			const isSelected = activeIata && loc.iata.toUpperCase() === activeIata.toUpperCase() ? 'selected' : '';
			const flag = getFlagEmojiText(loc.cca2);
			const countryNameEn = getCountryDisplayNameEn(loc.cca2);
			const countryName = getCountryDisplayName(loc.cca2);
			html += '<option value="' + loc.iata + '" data-cca2="' + (loc.cca2 || '') + '" data-search="' + (loc.iata + ' ' + loc.city + ' ' + (loc.cca2 || '') + ' ' + countryNameEn + ' ' + countryName).toLowerCase() + '" ' + isSelected + '>' + flag + ' ' + countryNameEn + ' (' + countryName + ')' + ' - ' + loc.city + ' (' + loc.iata + ')</option>';
		}
	});
	select.innerHTML = html;
}
function filterGlobalLocations() {
	const q = (document.getElementById('global-location-search').value || '').toLowerCase().trim();
	const select = document.getElementById('location-select');
	if (!select) return;
	const activeIata = select.value;
	if (!q) { renderGlobalLocationsUI(window._globalLocationsList, activeIata); return; }
	const filtered = window._globalLocationsList.filter(loc => loc.iata && loc.city && (loc.iata + ' ' + loc.city + ' ' + (loc.cca2 || '') + ' ' + getCountryDisplayNameEn(loc.cca2) + ' ' + getCountryDisplayName(loc.cca2)).toLowerCase().includes(q));
	renderGlobalLocationsUI(filtered, activeIata);
}
async function loadLocations() {
	const select = document.getElementById('location-select');
	if (!select) return;
	try {
		const statusRes = await fetch('/api/proxy-ip');
		let activeIata = '';
		if (statusRes.ok) {
			const statusData = await statusRes.json();
			activeIata = statusData.iata || '';
			window._globalActiveIata = activeIata;
			window._globalActiveCountry = statusData.country || '';
			if (typeof window.applyEchSettings === 'function') window.applyEchSettings(statusData);
		}
		const res = await fetch('/locations');
		if (!res.ok) throw new Error();
		const locations = await res.json();
		window._globalLocationsList = Array.isArray(locations) ? locations : [];
		renderGlobalLocationsUI(window._globalLocationsList, activeIata);
	} catch (err) {
		select.innerHTML = '<option value="">⚠️ خطا در دریافت لوکیشن‌ها</option>';
	}
}
async function saveSettings() {
	const btn = document.getElementById('save-settings-btn');
	const select = document.getElementById('location-select');
	const iata = select ? select.value : '';
	const selectedOption = select && select.selectedIndex >= 0 ? select.options[select.selectedIndex] : null;
	const cca2 = selectedOption ? (selectedOption.dataset.cca2 || '') : '';
	if (btn) { btn.disabled = true; btn.innerText = 'در حال ذخیره...'; }
	try {
		let resolvedIp = '';
		let countryResolveFailed = false;
		if (iata) {
			const domain = iata.toLowerCase() + '.proxyip.cmliussss.net';
			let ips = [];
			try {
				const dnsRes = await fetch('https://cloudflare-dns.com/dns-query?name=' + domain + '&type=A', {
					headers: { 'accept': 'application/dns-json' }
				});
				if (dnsRes.ok) {
					const dnsData = await dnsRes.json();
					if (dnsData.Answer && dnsData.Answer.length > 0) {
						ips = dnsData.Answer.filter(ans => ans.type === 1).map(ans => ans.data);
					}
				}
			} catch (e) {}
			if (ips.length > 0) {
				/* همیشه اولین IP لیست انتخاب می‌شود (نه رندوم) تا هر کشوری، فارغ از تعداد IPهاش، ثابت بماند */
				resolvedIp = ips[0];
			} else {
				countryResolveFailed = true;
			}
		}
		const response = await fetch('/api/proxy-ip', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ proxy_ip: resolvedIp, iata: countryResolveFailed ? '' : (iata ? iata.toUpperCase() : ''), country: countryResolveFailed ? '' : (cca2 ? cca2.toUpperCase() : '') })
		});
		if (response.ok) {
			if (countryResolveFailed) {
				showToast('⚠️ این کشور در حال حاضر IP فعالی نداره؛ یه کشور دیگه امتحان کنید.');
			} else {
				window._globalActiveIata = iata ? iata.toUpperCase() : '';
				window._globalActiveCountry = cca2 ? cca2.toUpperCase() : '';
				toggleSettingsModal(false);
				showToast('✅ تنظیمات ذخیره شد.' + (iata && resolvedIp ? ' آی‌پی: ' + resolvedIp : ' آدرس پروکسی پیش‌فرض شد.'));
			}
		} else {
			showToast('❌ خطا در ذخیره تنظیمات');
		}
	} catch (err) {
		showToast('❌ خطا در برقراری ارتباط با سرور');
	} finally {
		if (btn) { btn.disabled = false; btn.innerText = 'ذخیره تنظیمات'; }
	}
}
window.toggleUserProxyMode = function(isSocksMode) {
	const socksContainer = document.getElementById('user-socks5-container');
	const socksInput = document.getElementById('user-socks5-input');
	if (isSocksMode) {
		if (socksContainer) socksContainer.classList.remove('opacity-50', 'pointer-events-none');
		if (socksInput) socksInput.disabled = false;
	} else {
		if (socksContainer) socksContainer.classList.add('opacity-50', 'pointer-events-none');
		if (socksInput) socksInput.disabled = true;
	}
};
window.toggleUserIataLock = function(isEnabled) {
	const iataInput = document.getElementById('input-user-proxy-iata');
	if (iataInput) {
		iataInput.disabled = !isEnabled;
		if (!isEnabled) {
			iataInput.value = '';
			window.userProxyIata = null;
			if (typeof window.updateUserIataPreview === 'function') window.updateUserIataPreview();
		}
	}
};
async function loadProxyFlags() {
	const badges = document.querySelectorAll('.async-proxy-flag');
	if (badges.length === 0) return;
	let cache = {};
	try { cache = JSON.parse(localStorage.getItem('proxy_flag_cache_v2') || '{}'); } catch(e) {}
	for (let badge of badges) {
		const proxyStr = badge.getAttribute('data-proxy');
		if (!proxyStr) continue;
		if (cache[proxyStr]) {
			/* کش کد کشور (۲ حرف) را ذخیره می‌کند؛ برای نمایش SVG می‌سازیم */
			const cachedCc = cache[proxyStr];
			badge.innerHTML = (typeof cachedCc === 'string' && /^[a-zA-Z]{2}$/.test(cachedCc) && typeof getFlagEmoji === 'function') ? getFlagEmoji(cachedCc) : '<span class="alis-flag-globe">🌐</span>';
			badge.classList.remove('async-proxy-flag');
			continue;
		}
		badge.classList.remove('async-proxy-flag');
		try {
			const controller = new AbortController();
			const timeoutId = setTimeout(() => controller.abort(), 4000);
			const res = await fetch('/api/test-proxy', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ proxy: proxyStr }),
				signal: controller.signal
			});
			clearTimeout(timeoutId);
			const data = await res.json();
			let flagSvg = '<span class="alis-flag-globe">🌐</span>';
			if (res.ok && data.success && data.country) {
				flagSvg = typeof getFlagEmoji === 'function' ? getFlagEmoji(data.country) : flagSvg;
				/* کش کد کشور (۲ حرف بزرگ) را ذخیره می‌کند تا هم برای UI (SVG) و هم remark (text) قابل استفاده باشد */
				cache[proxyStr] = data.country.toUpperCase();
				localStorage.setItem('proxy_flag_cache_v2', JSON.stringify(cache));
			}
			badge.innerHTML = flagSvg;
		} catch (e) {
			badge.innerHTML = '<span class="alis-flag-globe">🌐</span>';
		}
	}
}
window.testDirectPing = async function() {
	const btn = document.getElementById('test-direct-btn');
	const clientPingEl = document.getElementById('client-to-server-ping');
	const serverPingEl = document.getElementById('server-to-net-ping');
	if (!clientPingEl || !serverPingEl) return;

	if (btn) {
		btn.disabled = true;
		btn.innerHTML = '<svg class="w-3.5 h-3.5 animate-spin" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"></path></svg><span> در حال تست...</span>';
	}
	clientPingEl.innerText = 'تست...';
	clientPingEl.className = 'text-[10px] font-bold text-amber-500';
	serverPingEl.innerText = 'تست...';
	serverPingEl.className = 'text-[10px] font-bold text-amber-500';

	try {
		const startClient = Date.now();
		await fetch('/icon.svg?t=' + startClient, { method: 'HEAD', cache: 'no-store' });
		const elapsed = Date.now() - startClient;
		let cColor = "text-red-500";
		if (elapsed <= 150) cColor = "text-green-500";
		else if (elapsed <= 300) cColor = "text-amber-500";
		clientPingEl.innerText = elapsed + ' ms';
		clientPingEl.className = 'text-[10px] font-bold ' + cColor;
	} catch (e) {
		clientPingEl.innerText = 'خطا';
		clientPingEl.className = 'text-[10px] font-bold text-red-500';
	}

	try {
		const controller = new AbortController();
		const timeoutId = setTimeout(() => controller.abort(), 6000);
		const res = await fetch('/api/test-proxy', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ proxy: 'direct', skip_country: true }),
			signal: controller.signal
		});
		clearTimeout(timeoutId);
		const data = await res.json();
		if (res.ok && data.success) {
			const sPing = data.ping;
			let sColor = "text-red-500";
			if (sPing <= 50) sColor = "text-green-500";
			else if (sPing <= 150) sColor = "text-amber-500";
			serverPingEl.innerText = sPing + ' ms';
			serverPingEl.className = 'text-[10px] font-bold ' + sColor;
		} else {
			serverPingEl.innerText = 'خطا';
			serverPingEl.className = 'text-[10px] font-bold text-red-500 text-center';
		}
	} catch (e) {
		serverPingEl.innerText = 'خطا';
		serverPingEl.className = 'text-[10px] font-bold text-red-500 text-center';
	}

	if (btn) {
		btn.disabled = false;
		btn.innerHTML = '<svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 10V3L4 14h7v7l9-11h-7z"></path></svg><span>تست اتصال مستقیم</span>';
	}
};
async function testUserSocksProxy() {
	const btn = document.getElementById('test-user-proxy-btn');
	if (btn) {
		btn.disabled = true;
		btn.innerText = 'صبر کنید...';
	}
	window.proxyPingMap = {};
	const promises = window.proxyFieldsData.map(async (val, idx) => {
		const resultSpan = document.getElementById('proxy-ping-label-' + idx);
		const proxyStr = (val || "").trim();
		if (!proxyStr) {
			if (resultSpan) {
				resultSpan.innerText = 'وارد نشده!';
				resultSpan.className = 'text-[10px] font-bold text-red-500 block mt-0.5 text-center';
			}
			return;
		}
		if (resultSpan) {
			resultSpan.innerText = 'در حال تست...';
			resultSpan.className = 'text-[10px] font-bold text-amber-500 block mt-0.5 text-center';
		}
		const controller = new AbortController();
		const timeoutId = setTimeout(() => controller.abort(), 5000);
		try {
			const res = await fetch('/api/test-proxy', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ proxy: proxyStr }),
				signal: controller.signal
			});
			clearTimeout(timeoutId);
			const data = await res.json();
			if (res.ok && data.success) {
				const flag = typeof getFlagEmoji === 'function' ? getFlagEmoji(data.country) : '🌐';
				if (resultSpan) {
					resultSpan.innerHTML = flag + ' پینگ: ' + data.ping + 'ms';
					resultSpan.className = 'text-[10px] font-bold text-green-600 block mt-0.5 text-center';
					window.proxyPingMap[proxyStr] = { text: resultSpan.innerHTML, className: resultSpan.className };
				}
			} else {
				if (resultSpan) {
					resultSpan.innerText = 'خطا: ' + (data.error || 'ناموفق');
					resultSpan.className = 'text-[10px] font-bold text-red-500 block mt-0.5 break-words text-center';
					window.proxyPingMap[proxyStr] = { text: resultSpan.innerText, className: resultSpan.className };
				}
			}
		} catch (e) {
			clearTimeout(timeoutId);
			if (resultSpan) {
				if (e.name === 'AbortError') resultSpan.innerText = 'تایم‌اوت (خراب)';
				else resultSpan.innerText = 'خطا در ارتباط';
				resultSpan.className = 'text-[10px] font-bold text-red-500 block mt-0.5 text-center';
				window.proxyPingMap[proxyStr] = { text: resultSpan.innerText, className: resultSpan.className };
			}
		}
	});
	await Promise.all(promises);
	if (btn) {
		btn.disabled = false;
		btn.innerText = 'تست پـروکـسـی';
	}
}
		
		
		
		async function changeAdminPassword() {
			const currentPwd = document.getElementById('change-pwd-current').value.trim();
			const newPwd = document.getElementById('change-pwd-new').value.trim();
			const btn = document.getElementById('change-pwd-btn');
			if (!currentPwd || !newPwd) {
				alert('⚠️ وارد کردن رمز عبور فعلی و جدید الزامی است!');
				return;
			}
			if (newPwd.length < 4) {
				alert('⚠️ رمز عبور جدید باید حداقل ۴ کاراکتر باشد!');
				return;
			}
			btn.disabled = true;
			btn.innerText = 'در حال تغییر...';
			try {
				const response = await fetch('/api/change-password', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ current_password: currentPwd, new_password: newPwd })
				});
				const data = await response.json();
				if (response.ok && data.success) {
					alert('✅ رمز عبور با موفقیت تغییر کرد.');
					document.getElementById('change-pwd-current').value = '';
					document.getElementById('change-pwd-new').value = '';
					toggleSettingsModal(false);
				} else {
					alert('❌ خطا: ' + (data.error || 'عملیات ناموفق بود'));
				}
			} catch (err) {
				alert('خطا در برقراری ارتباط با سرور');
			} finally {
				btn.disabled = false;
				btn.innerText = 'تغییر رمز عبور';
			}
		}
		async function logoutAdmin() {
			if (await customConfirm('آیا می‌خواهید از پـنـل خارج شوید؟ ⚠️ ')) {
				try {
					await fetch('/api/logout', { method: 'POST' });
				} catch (err) {}
				window.location.reload();
			}
		}
const CURRENT_VERSION = '3.1.1';
const UPDATE_FIX = "constsCURRENT_VERSION='d.d.d'";
		window.autoUpdateStatusCache = false;
		async function checkAutoUpdateSetup() {
			try {
				const res = await fetch('/api/auto-update-setup', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ action: 'check' })
				});
				const data = await res.json();
				window.autoUpdateStatusCache = data.auto_update;
				const toggle = document.getElementById('auto-update-toggle');
				if (toggle) toggle.checked = data.auto_update;
				return data;
			} catch(e) { return null; }
		}
		async function toggleGfx(isChecked) {
			document.documentElement.classList.toggle('gfx-off', !isChecked);
			localStorage.setItem('gfx-enabled', isChecked ? 'true' : 'false');
			try {
				await fetch('/api/settings/bulk', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ settings: { gfx_enabled: isChecked ? '1' : '0' } })
				});
			} catch (e) {}
			showToast('⚙️ تنظیمات گرافیکی تغییر کرد. در حال بارگذاری مجدد...');
			setTimeout(() => window.location.reload(), 1200);
		}
		async function handleAutoUpdateToggle(el) {
			const isChecked = el.checked;
			el.disabled = true;
			try {
				if (isChecked) {
					const status = await checkAutoUpdateSetup();
					if (status && !status.has_token) {
						el.checked = false;
						window.pendingCoreAction = 'enable_auto_update';
						toggleTokenModal(true);
					} else {
						const res = await fetch('/api/auto-update-setup', {
							method: 'POST',
							headers: { 'Content-Type': 'application/json' },
							body: JSON.stringify({ action: 'enable' })
						});
						const data = await res.json();
						if (res.ok && data.success) {
							showToast('✅ آپدیت خودکار فعال شد.');
							window.autoUpdateStatusCache = true;
							el.checked = true;
						} else {
							el.checked = false;
							alert('❌ ' + (data.error || 'خطا در فعال‌سازی'));
						}
					}
				} else {
					const res = await fetch('/api/auto-update-setup', {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify({ action: 'disable' })
					});
					if (res.ok) {
						showToast('✅ آپدیت خودکار غیرفعال شد.');
						window.autoUpdateStatusCache = false;
					} else {
						el.checked = true;
					}
				}
			} finally {
				el.disabled = false;
			}
		}
		async function checkForUpdates(isManual = false) {
			try {
				if (isManual) {
					document.getElementById('update-toggle').classList.add('animate-pulse');
				}
				const res = await fetchWithFallbackUI('thisone.js?t=' + Date.now());
				if (!res.ok) throw new Error('Network response was not ok');
				const text = await res.text();
				const match = text.match(/CURRENT_VERSION.*?['"]([0-9]+.[0-9]+.[0-9]+)['"]/i);
				const latestVersion = match ? match[1] : null;
				if (isManual) {
					document.getElementById('update-toggle').classList.remove('animate-pulse');
				}
				if (latestVersion && latestVersion !== CURRENT_VERSION) {
					document.getElementById('update-toggle').className = "p-2 rounded-md bg-red-100 dark:bg-red-900/60 border border-red-500 hover:bg-red-200 dark:hover:bg-red-900/80 transition text-red-700 dark:text-red-400 shadow-[0_0_15px_rgba(239,68,68,0.6)] animate-pulse relative";
					const badge = document.getElementById('update-badge');
					if (badge) badge.remove();
					if (window.autoUpdateStatusCache && !isManual) {
						const lastUp = parseInt(sessionStorage.getItem('zeus_last_update') || '0', 10);
						if (Date.now() - lastUp < 180000) return;
						showToast('نسخه جدید یافت شد. در حال آپدیت خودکار...');
						await applyUpdate();
						return;
					}
					if (isManual) {
						toggleUpdateModal(true, latestVersion);
					}
				} else {
					if (isManual) {
						alert('شما در حال استفاده از آخرین نسخه (v' + CURRENT_VERSION + ') هستید.');
					}
				}
			} catch (err) {
				if (isManual) {
					document.getElementById('update-toggle').classList.remove('animate-pulse');
					alert('خطا در بررسی آپدیت از گیت هاب.');
				}
			}
		}
		function toggleTokenModal(show) {
			setModalState('token-modal', show);
			if (!show) document.getElementById('update-token-input').value = '';
		}
		async function submitTokenForUpdate() {
			const token = document.getElementById('update-token-input').value.trim();
			if (!token) {
				alert('لطفاً توکن را وارد کنید.');
				return;
			}
			toggleTokenModal(false);
			if (window.pendingCoreAction === 'enable_auto_update') {
				try {
					const res = await fetch('/api/auto-update-setup', {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify({ action: 'enable', token: token })
					});
					const data = await res.json();
					if (res.ok && data.success) {
						showToast('✅ آپدیت خودکار با موفقیت فعال شد.');
						window.autoUpdateStatusCache = true;
						const toggle = document.getElementById('auto-update-toggle');
						if (toggle) toggle.checked = true;
					} else {
						alert('❌ خطا در بررسی توکن: ' + (data.error || 'ناشناخته'));
					}
				} catch(e) {
					alert('❌ خطا در ارتباط با سرور');
				}
				window.pendingCoreAction = null;
				return;
			}
			handleCoreAction(window.pendingCoreAction || 'update', token);
		}
		async function applyUpdate(token = null) {
			await handleCoreAction('update', token);
		}
let cachedIpsData = {};
async function fetchIpsList() {
	try {
		const response = await fetchWithFallbackUI('ips.txt');
		if (!response.ok) throw new Error('Fetch failed');
		const text = await response.text();
		const blocks = text.split('----------');
		cachedIpsData = {};
		blocks.forEach(block => {
			const lines = block.trim().split('\\n').map(l => l.trim()).filter(l => l.length > 0);
			if (lines.length === 0) return;
			let opName = "Unknown";
			const ips = [];
			lines.forEach(line => {
				if (line.includes('#')) {
					opName = line.split('#')[1].trim();
				} else if (!line.startsWith('[source')) {
					ips.push(line);
				}
			});
			if (ips.length > 0) {
				cachedIpsData[opName] = ips;
			}
		});
		populateIpSelect();
	} catch (err) {
		alert('Failed to load IP list from GitHub.');
		toggleIpSelectorModal(false);
	}
}
/* پر کردن خودکار چند آی‌پی تمیز از همون آدرس (ips.txt) بدون نیاز به باز کردن اسکنر/مخزن آی‌پی */
window.autoFillCleanIps = async function(count) {
	const n = count || 2;
	const ipsInput = document.getElementById('input-ips');
	if (!ipsInput) return;
	try {
		let availableIps = [];
		if (!cachedIpsData || Object.keys(cachedIpsData).length === 0) {
			const response = await fetchWithFallbackUI('ips.txt');
			if (response.ok) {
				const text = await response.text();
				const blocks = text.split('----------');
				blocks.forEach(block => {
					const lines = block.trim().split('\\n').map(l => l.trim()).filter(l => l.length > 0);
					lines.forEach(line => {
						if (!line.includes('#') && !line.startsWith('[source')) availableIps.push(line);
					});
				});
			}
		} else {
			Object.values(cachedIpsData).forEach(ips => { availableIps = availableIps.concat(ips); });
		}
		availableIps = [...new Set(availableIps)];
		if (availableIps.length === 0) return;
		const shuffled = availableIps.slice();
		for (let i = shuffled.length - 1; i > 0; i--) {
			const j = Math.floor(Math.random() * (i + 1));
			[shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
		}
		const selected = shuffled.slice(0, n);
		if (selected.length > 0) ipsInput.value = selected.join('\\n');
	} catch (e) {}
};
function populateIpSelect() {
	const select = document.getElementById('ip-operator-select');
	select.innerHTML = '<option value="all">همه (توصیه شده)</option>';
	Object.keys(cachedIpsData).forEach(op => {
		const option = document.createElement('option');
		option.value = op;
		option.textContent = op;
		select.appendChild(option);
	});
}
function toggleIpSelectorModal(show) {
	setModalState('ip-selector-modal', show);
	if (!show) {
		const rotateToggle = document.getElementById('input-auto-rotate-ip-toggle');
		if (rotateToggle) rotateToggle.checked = false;
		const rotateTime = document.getElementById('input-auto-rotate-ip-time');
		if (rotateTime) rotateTime.value = '';
		if (typeof window.toggleAutoRotateIpInputs === 'function') window.toggleAutoRotateIpInputs(false);
	}
}
function toggleIpScannerModal(show) {
	setModalState('ip-scanner-modal', show);
}

function openIpScannerModal() {
	toggleIpScannerModal(true);
}

function copyScannerCode(text, btn) {
	navigator.clipboard.writeText(text).then(() => {
		const originalHtml = btn.innerHTML;
		const originalClasses = btn.className;
		
		btn.innerHTML = '<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M5 13l4 4L19 7"></path></svg><span>کپی شد!</span>';
		btn.className = 'w-full flex items-center justify-center gap-1.5 py-2 bg-green-50 dark:bg-green-900/30 border border-green-500 text-green-600 dark:text-green-400 rounded text-xs font-bold transition shadow-sm';
		
		setTimeout(() => { 
			btn.innerHTML = originalHtml;
			btn.className = originalClasses;
		}, 2000);
	}).catch(() => {
		alert('خطا در کپی متن!');
	});
}
async function openIpSelectorModal() {
	toggleIpSelectorModal(true);
	document.getElementById('ip-loading-state').classList.remove('hidden');
	document.getElementById('ip-selection-form').classList.add('hidden');
	await fetchIpsList();
	const op = document.getElementById('hidden-ip-operator').value;
	const selectOp = document.getElementById('ip-operator-select');
	if (selectOp.querySelector('option[value="' + op + '"]')) {
		selectOp.value = op;
	} else {
		selectOp.value = 'all';
	}
	document.getElementById('ip-count-input').value = document.getElementById('hidden-ip-count').value || 20;
	const isAuto = document.getElementById('hidden-auto-rotate').value === '1';
	document.getElementById('input-auto-rotate-ip-toggle').checked = isAuto;
	document.getElementById('input-auto-rotate-ip-time').value = document.getElementById('hidden-rotate-time').value;
	if (typeof window.toggleAutoRotateIpInputs === 'function') window.toggleAutoRotateIpInputs(isAuto);
	document.getElementById('ip-loading-state').classList.add('hidden');
	document.getElementById('ip-selection-form').classList.remove('hidden');
}
function applySelectedIps() {
	const operator = document.getElementById('ip-operator-select').value;
	let count = parseInt(document.getElementById('ip-count-input').value, 10);
	if (isNaN(count) || count < 1) count = 10;
	let availableIps = [];
	if (operator === 'all') {
		Object.values(cachedIpsData).forEach(ips => {
			availableIps = availableIps.concat(ips);
		});
	} else {
		availableIps = cachedIpsData[operator] || [];
	}
	availableIps = [...new Set(availableIps)];
	let selectedIps = [];
	if (count >= availableIps.length) {
		selectedIps = availableIps;
	} else {
		const shuffled = availableIps.slice();
		for (let i = shuffled.length - 1; i > 0; i--) {
			const j = Math.floor(Math.random() * (i + 1));
			[shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
		}
		selectedIps = shuffled.slice(0, count);
	}
	document.getElementById('input-ips').value = selectedIps.join('\\n');
	document.getElementById('hidden-auto-rotate').value = document.getElementById('input-auto-rotate-ip-toggle').checked ? '1' : '0';
	document.getElementById('hidden-rotate-time').value = document.getElementById('input-auto-rotate-ip-time').value || '';
	document.getElementById('hidden-ip-operator').value = operator;
	document.getElementById('hidden-ip-count').value = count;
	toggleIpSelectorModal(false);
}
document.addEventListener('DOMContentLoaded', () => {
			const versionBadge = document.getElementById('panel-version');
			if (versionBadge) versionBadge.innerText = 'v' + CURRENT_VERSION;
			renderPortCheckboxes();
			loadUsers();
			if (typeof loadLocations === 'function') loadLocations();
			window.usersRefreshIntervalId = null;
			window.startRefreshInterval = function(intervalMs) {
				if (window.usersRefreshIntervalId) {
					clearInterval(window.usersRefreshIntervalId);
				}
				window.usersRefreshIntervalId = setInterval(() => {
					if (!document.hidden) loadUsers(true);
				}, intervalMs);
			};
			window.changeRefreshRate = function(val) {
				const ms = parseInt(val, 10);
				localStorage.setItem('zeus_refresh_rate', ms);
				window.startRefreshInterval(ms);
				showToast('نرخ رفرش پـنـل تغییر کرد');
			};
			const savedRate = localStorage.getItem('zeus_refresh_rate');
			const initialRate = savedRate ? parseInt(savedRate, 10) : 10000;
			const selectEl = document.getElementById('refresh-rate-select');
			if (selectEl) {
				selectEl.value = String(initialRate);
			}
			window.startRefreshInterval(initialRate);
			const gfxToggleEl = document.getElementById('gfx-toggle');
			if (gfxToggleEl) gfxToggleEl.checked = localStorage.getItem('gfx-enabled') !== 'false';
			checkAutoUpdateSetup().then(() => {
				setTimeout(() => checkForUpdates(false), 1000);
			});
			setInterval(() => {
				if (!document.hidden) checkForUpdates(false);
			}, 300000);
			setTimeout(() => checkGlobalMessage(), 3000);
			setInterval(() => {
				if (!document.hidden) checkGlobalMessage();
			}, 60000);
			window.addEventListener('mousedown', (e) => {
				window._modalMouseDownTarget = e.target;
			});
			window.addEventListener('click', (e) => {
				if (window._modalMouseDownTarget && window._modalMouseDownTarget !== e.target) return;
				if (e.target.id === 'user-modal') toggleModal(false);
				if (e.target.id === 'user-edit-modal') closeUserModal();
				if (e.target.id === 'ip-selector-modal') toggleIpSelectorModal(false);
				if (e.target.id === 'ip-scanner-modal') toggleIpScannerModal(false);
				if (e.target.id === 'settings-modal') toggleSettingsModal(false);
				if (e.target.id === 'update-modal') toggleUpdateModal(false);
				if (e.target.id === 'token-modal') toggleTokenModal(false);
				if (e.target.id === 'qr-modal') toggleQrModal(false);
				if (e.target.id === 'usage-warning-modal') closeUsageWarning();
				if (e.target.id === 'global-message-modal') {
					const closeBtn = document.getElementById('global-message-close-btn');
					if (closeBtn) closeBtn.click();
				}
				if (e.target.id === 'custom-confirm-modal') {
					const cancelBtn = document.getElementById('custom-confirm-cancel');
					if (cancelBtn) cancelBtn.click();
				}
			});
		});
function toggleProxySelectorModal(show) { setModalState('proxy-selector-modal', show); }
		async function loadVipCountries() {
			const select = document.getElementById('vip-country-select');
			const btn = document.getElementById('vip-fetch-btn');
			select.innerHTML = '<option value="">در حال بررسی مخزن...</option>';
			try {
				const res = await fetchWithFallbackUIVIP('vip-list');
				if (!res.ok) throw new Error('API Error');
				const data = await res.json();
				const validCountries = data
					.filter(function(file) { return file.name.endsWith('.txt'); })
					.map(function(file) { return file.name.replace('.txt', '').toUpperCase(); });
				if (validCountries.length === 0) throw new Error('Empty');
				validCountries.sort(function(a, b) {
					const nameA = typeof getCountryDisplayNameEn === 'function' ? getCountryDisplayNameEn(a) : a;
					const nameB = typeof getCountryDisplayNameEn === 'function' ? getCountryDisplayNameEn(b) : b;
					return nameA.localeCompare(nameB);
				});
				select.innerHTML = '<option value="">یک کشور VIP انتخاب کنید...</option>';
				validCountries.forEach(function(country) {
					const option = document.createElement('option');
					option.value = country;
					/* <option> قادر به رندر HTML نیست، از نسخه متنی emoji استفاده می‌کنیم */
					const flag = typeof getFlagEmojiText === 'function' ? getFlagEmojiText(country) : '🌐';
					const nameFa = typeof getCountryDisplayName === 'function' ? getCountryDisplayName(country) : '';
					option.textContent = flag + ' ' + country + (nameFa ? ' - ' + nameFa : '');
					select.appendChild(option);
				});
				btn.disabled = false;
			} catch (err) {
				select.innerHTML = '<option value="">پـروکـسـی اختصاصی موجود نیست</option>';
				btn.disabled = true;
			}
		}
		async function loadVipProxy() {
			const select = document.getElementById('vip-country-select');
			const country = select.value;
			const btn = document.getElementById('vip-fetch-btn');
			if (!country) return;
			btn.disabled = true;
			btn.innerText = '...';
			try {
				const res = await fetchWithFallbackUIVIP('proxy_vip/' + country + '.txt?t=' + Date.now());
				if (!res.ok) throw new Error('فایل یافت نشد');
				const text = await res.text();
				const lines = text.split('\\n').map(function(l) { return l.trim(); }).filter(function(l) { return l.length > 5; });
				if (lines.length > 0) {
					const randomProxy = lines[Math.floor(Math.random() * lines.length)];
					window.proxyFieldsData[window.activeProxyIndex || 0] = randomProxy;
					if (typeof window.renderProxyFieldsUI === 'function') window.renderProxyFieldsUI();
					const userProxyResult = document.getElementById('test-user-proxy-result');
					if (userProxyResult) {
						userProxyResult.innerText = '';
					}
					toggleProxySelectorModal(false);
					showToast('✅ پـروکـسـی اختصاصی با موفقیت اعمال شد.');
					testUserSocksProxy();
				} else {
					alert('فایل پـروکـسـی این کشور خالی است.');
				}
			} catch (e) {
				alert('خطا در دریافت پـروکـسـی اختصاصی.');
			} finally {
				btn.disabled = false;
				btn.innerText = 'دریافت';
			}
		}
		async function openProxySelectorModal() {
			toggleProxySelectorModal(true);
			const select = document.getElementById('proxy-country-select');
			const fetchBtn = document.getElementById('proxy-fetch-btn');
			const countriesList = [
		  "AA", "AD", "AE", "AF", "AG", "AI", "AL", "AM", "AO", "AQ", "AR",
		  "AS", "AT", "AU", "AW", "AX", "AZ", "BA", "BB", "BD", "BE",
		  "BF", "BG", "BH", "BI", "BJ", "BL", "BM", "BN", "BO", "BQ",
		  "BR", "BS", "BT", "BV", "BW", "BY", "BZ", "CA", "CC", "CD",
		  "CF", "CG", "CH", "CI", "CK", "CL", "CM", "CN", "CO", "CR",
		  "CU", "CV", "CW", "CX", "CY", "CZ", "DE", "DJ", "DK", "DM",
		  "DO", "DZ", "EC", "EE", "EG", "EH", "ER", "ES", "ET", "FI",
		  "FJ", "FK", "FM", "FO", "FR", "GA", "GB", "GD", "GE", "GF",
		  "GG", "GH", "GI", "GL", "GM", "GN", "GP", "GQ", "GR", "GS",
		  "GT", "GU", "GW", "GY", "HK", "HM", "HN", "HR", "HT", "HU",
		  "ID", "IE", "IL", "IM", "IN", "IO", "IQ", "IR", "IS", "IT",
		  "JE", "JM", "JO", "JP", "KE", "KG", "KH", "KI", "KM", "KN",
		  "KP", "KR", "KW", "KY", "KZ", "LA", "LB", "LC", "LI", "LK",
		  "LR", "LS", "LT", "LU", "LV", "LY", "MA", "MC", "MD", "ME",
		  "MF", "MG", "MH", "MK", "ML", "MM", "MN", "MO", "MP", "MQ",
		  "MR", "MS", "MT", "MU", "MV", "MW", "MX", "MY", "MZ", "NA",
		  "NC", "NE", "NF", "NG", "NI", "NL", "NO", "NP", "NR", "NU",
		  "NZ", "OM", "PA", "PE", "PF", "PG", "PH", "PK", "PL", "PM",
		  "PN", "PR", "PS", "PT", "PW", "PY", "QA", "RE", "RO", "RS",
		  "RU", "RW", "SA", "SB", "SC", "SD", "SE", "SG", "SH", "SI",
		  "SJ", "SK", "SL", "SM", "SN", "SO", "SR", "SS", "ST", "SV",
		  "SX", "SY", "SZ", "TC", "TD", "TF", "TG", "TH", "TJ", "TK",
		  "TL", "TM", "TN", "TO", "TR", "TT", "TV", "TW", "TZ", "UA",
		  "UG", "UM", "US", "UY", "UZ", "VA", "VC", "VE", "VG", "VI",
		  "VN", "VU", "WF", "WS", "YE", "YT", "ZA", "ZM", "ZW"
			];
			select.innerHTML = '';
			countriesList.forEach(function(country) {
				const option = document.createElement('option');
				option.value = country;
				/* <option> قادر به رندر HTML نیست، از نسخه متنی emoji استفاده می‌کنیم */
				const flag = typeof getFlagEmojiText === 'function' ? getFlagEmojiText(country) : '🌐';
				option.textContent = flag + ' ' + country;
				select.appendChild(option);
			});
			fetchBtn.disabled = false;
			loadVipCountries();
		}
async function fetchAndLoadProxy() {
	const select = document.getElementById("proxy-country-select");
	const country = select.value;
	if (!country) return;
	const loadingState = document.getElementById("proxy-loading-state");
	const formState = document.getElementById("proxy-selection-form");
	const fetchBtn = document.getElementById("proxy-fetch-btn");
	loadingState.classList.remove("hidden");
	loadingState.innerText = "در حال دریافت لیست پـروکـسـی‌ها...";
	formState.classList.add("hidden");
	fetchBtn.disabled = true;
	try {
		const sources = [
			{ url: "proxy/" + country.toUpperCase() + ".txt", prefix: "" }
		];
		const responses = await Promise.allSettled(sources.map(src => 
			fetchWithFallbackUI(src.url).then(async res => {
				if (!res.ok) throw new Error();
				const text = await res.text();
				return { text: text, prefix: src.prefix };
			})
		));
		let combinedProxies = [];
		for (const res of responses) {
			if (res.status === "fulfilled" && res.value && res.value.text) {
				const rawLines = res.value.text.split("\\n");
				for (let line of rawLines) {
					line = line.trim();
					if (line.length > 5) {
						combinedProxies.push(line);
					}
				}
			}
		}
		let lines = [...new Set(combinedProxies.map(l => {
			if (l.match(/^(socks4|socks5|socks|http|https|tg):\\/\\//i) || l.includes("t.me/socks")) {
				return l;
			}
			return "socks5://" + l;
		}))];
		if (lines.length > 0) {
			for (let i = lines.length - 1; i > 0; i--) {
				const j = Math.floor(Math.random() * (i + 1));
				[lines[i], lines[j]] = [lines[j], lines[i]];
			}
			let bestProxy = null;
			let fallbackProxy = null;
			const BATCH_SIZE = 5;
			for (let i = 0; i < lines.length; i += BATCH_SIZE) {
				const batch = lines.slice(i, i + BATCH_SIZE);
				loadingState.innerText = "تعداد " + lines.length + " پـروکـسـی پیدا شد درحال اسکن\\nاسکن گروه " + (Math.floor(i / BATCH_SIZE) + 1) + " (۵ تست برای هر کدام)...";
				const testResults = await Promise.allSettled(batch.map(async (candidate) => {
					let successCount = 0;
					let totalPing = 0;
					let failCount = 0;
					for(let t = 0; t < 5; t++) {
						const controller = new AbortController();
						const timeoutId = setTimeout(() => controller.abort(), 3500);
						try {
							const testRes = await fetch("/api/test-proxy", {
								method: "POST",
								headers: { "Content-Type": "application/json" },
								body: JSON.stringify({ proxy: candidate }),
								signal: controller.signal
							});
							clearTimeout(timeoutId);
							const testData = await testRes.json();
							if (testRes.ok && testData.success) {
								successCount++;
								totalPing += testData.ping;
							} else {
								failCount++;
							}
						} catch (err) {
							clearTimeout(timeoutId);
							failCount++;
						}
						if (failCount > 2) break;
					}
					if (successCount > 0) {
						return { proxy: candidate, successCount: successCount, avgPing: totalPing / successCount };
					}
					throw new Error();
				}));
				const successfulProxies = testResults
					.filter(r => r.status === "fulfilled")
					.map(r => r.value)
					.sort((a, b) => {
						if (b.successCount !== a.successCount) {
							return b.successCount - a.successCount;
						}
						return a.avgPing - b.avgPing;
					});
				if (successfulProxies.length > 0) {
					const topCandidate = successfulProxies[0];
					if (topCandidate.successCount >= 3) {
						bestProxy = topCandidate.proxy;
						break;
					} else if (!fallbackProxy || topCandidate.successCount > fallbackProxy.successCount) {
						fallbackProxy = topCandidate;
					}
				}
			}
			if (!bestProxy && fallbackProxy) {
				bestProxy = fallbackProxy.proxy;
			}
			if (bestProxy) {
				window.proxyFieldsData[window.activeProxyIndex || 0] = bestProxy;
				if (typeof window.renderProxyFieldsUI === 'function') window.renderProxyFieldsUI();
				const userProxyResult = document.getElementById("test-user-proxy-result");
				if (userProxyResult) {
					userProxyResult.innerText = "";
				}
				toggleProxySelectorModal(false);
				showToast("پـروکـسـی با بهترین امتیاز لود شد.");
				testUserSocksProxy();
			} else {
				alert("هیچ پـروکـسـی سالمی (حتی با یک پینگ موفق) یافت نشد.");
			}
		} else {
			alert("پـروکـسـی برای این کشور یافت نشد.");
		}
	} catch (e) {
		alert("خطا در دریافت لیست پـروکـسـی‌ها از سرور.");
	} finally {
		loadingState.classList.add("hidden");
		formState.classList.remove("hidden");
		fetchBtn.disabled = false;
	}
}
const WORKER_DONATE_URL = "https://si-491177.taile4bcbb.ts.net/donate";
		function toggleDonateModal(show) {
			setModalState('donate-modal', show);
			if (!show) {
				document.getElementById('donate-proxy-input').value = '';
				const resultSpan = document.getElementById('donate-result');
				if (resultSpan) {
					resultSpan.innerText = '';
					resultSpan.className = 'inline-block mt-1 text-[11px] font-bold transition-colors break-words leading-relaxed empty:hidden';
				}
			}
		}
		async function testAndDonateProxy() {
			const proxyInput = document.getElementById('donate-proxy-input').value.trim();
			const btn = document.getElementById('donate-submit-btn');
			const resultSpan = document.getElementById('donate-result');
			if (!proxyInput) {
				resultSpan.innerText = 'لطفاً پـروکـسـی را وارد کنید!';
				resultSpan.className = 'text-[11px] font-bold text-red-500 w-full mt-1';
				return;
			}
			if (!proxyInput.includes('@') || !proxyInput.split('@')[0].includes(':')) {
				resultSpan.innerText = '❌ پـروکـسـی باید دارای نام کاربری و رمز عبور باشد';
				resultSpan.className = 'text-[11px] font-bold text-red-500 w-full mt-1 break-words';
				return;
			}
			btn.disabled = true;
			btn.innerText = 'صبر کنید...';
			resultSpan.innerText = 'در حال تست با اسکنر پـنـل...';
			resultSpan.className = 'text-[11px] font-bold text-emerald-500 w-full mt-1';
			const controller = new AbortController();
			const timeoutId = setTimeout(() => controller.abort(), 6000);
			try {
				const testRes = await fetch('/api/test-proxy', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ proxy: proxyInput }),
					signal: controller.signal
				});
				clearTimeout(timeoutId);
				const testData = await testRes.json();
				if (!testRes.ok || !testData.success) {
					throw new Error(testData.error || 'پـروکـسـی مسدود یا خاموش است');
				}
				resultSpan.innerText = 'در حال بررسی اختصاصی بودن پـروکـسـی...';
				let protocol = "";
				const protoMatch = proxyInput.match(/^(socks4|socks5|socks|http|https):\\/\\//i);
				if (protoMatch) protocol = protoMatch[0];
				const hostPort = proxyInput.substring(proxyInput.lastIndexOf('@') + 1);
				const noAuthProxy = protocol + hostPort;
				let isOpenProxy = false;
				try {
					const ctlNoAuth = new AbortController();
					const tidNoAuth = setTimeout(() => ctlNoAuth.abort(), 4000);
					const resNoAuth = await fetch('/api/test-proxy', {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify({ proxy: noAuthProxy }),
						signal: ctlNoAuth.signal
					});
					clearTimeout(tidNoAuth);
					const dataNoAuth = await resNoAuth.json();
					if (resNoAuth.ok && dataNoAuth.success) {
						isOpenProxy = true;
					}
				} catch(e) {}
				if (isOpenProxy) {
					throw new Error('این پـروکـسـی عمومی و بدون رمز است (الکی یوزرنیم و پسورد نزن!)');
				}
				const countryCode = testData.country || 'UN';
				resultSpan.innerText = 'پـروکـسـی سالم و اختصاصی است! در حال ارسال (' + countryCode + ')...';
				const donateResponse = await fetch(WORKER_DONATE_URL, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({
						proxy: proxyInput,
						country: countryCode
					})
				});
				const donateData = await donateResponse.json();
				if (donateData.success) {
					resultSpan.innerText = '✅ ' + donateData.message;
					resultSpan.className = 'text-[11px] font-bold text-green-600 w-full mt-1';
					document.getElementById('donate-proxy-input').value = '';
				} else {
					resultSpan.innerText = '❌ خطا: ' + donateData.error;
					resultSpan.className = 'text-[11px] font-bold text-red-500 w-full mt-1 break-words';
				}
			} catch (error) {
				clearTimeout(timeoutId);
				let errorMsg = error.message;
				if (error.name === 'AbortError') errorMsg = 'تایم‌اوت در تست پـروکـسـی';
				resultSpan.innerText = '❌ خطا: ' + errorMsg;
				resultSpan.className = 'text-[11px] font-bold text-red-500 w-full mt-1 break-words';
			} finally {
				btn.disabled = false;
				btn.innerText = 'تست و اهدا';
			}
		}
		function toggleSupportModal(show) {
			const modal = document.getElementById('support-modal');
			const content = modal.firstElementChild;
			if (show) {
				modal.classList.remove('opacity-0', 'pointer-events-none');
				content.classList.remove('opacity-0', 'scale-95');
			} else {
				modal.classList.add('opacity-0', 'pointer-events-none');
				content.classList.add('opacity-0', 'scale-95');
			}
		}
window.addEventListener('click', (e) => {
	if (window._modalMouseDownTarget && window._modalMouseDownTarget !== e.target) return;
	if (e.target.id === 'proxy-selector-modal') toggleProxySelectorModal(false);
	if (e.target.id === 'donate-modal') toggleDonateModal(false);
});
	</script>
	${COMMON_WAVES_SCRIPT}
	  </body>
</html>`,
	status: `<!DOCTYPE html>
<html lang="fa" dir="rtl" class="dark">
<head>
	<meta charset="UTF-8">
	<meta name="viewport" content="width=device-width, initial-scale=1.0">
	<title>وضعیت اشتراک کاربر</title>
	${COMMON_HEAD}
	<style>
		body { font-family: 'Vazirmatn', sans-serif; }
		.glass {
			background: rgba(10, 10, 10, 0.6);
			border: 1px solid rgba(255, 255, 255, 0.05);
		}
		/* پرچم‌های SVG برای سازگاری با ویندوز */
		.alis-flag {
			display: inline-block;
			width: 1.35em;
			height: 1em;
			vertical-align: -0.15em;
			border-radius: 2px;
			background-size: cover;
			background-position: 50%;
			background-repeat: no-repeat;
		}
		.alis-flag-globe {
			font-size: 1.1em;
			line-height: 1;
			vertical-align: -0.05em;
		}
	</style>
</head>
<body class="bg-gray-50 text-gray-900 dark:bg-amoled-bg dark:text-zinc-100 min-h-screen flex flex-col items-center py-12 px-4 overflow-x-hidden">
	<div class="w-full max-w-xl glass rounded-md shadow-2xl p-6 md:p-8 relative overflow-hidden z-10">
		<div class="absolute -left-12 -top-12 w-40 h-40 bg-blue-500/10 rounded-full blur-3xl pointer-events-none"></div>
		<div class="absolute -right-12 -bottom-12 w-40 h-40 bg-purple-500/10 rounded-full blur-3xl pointer-events-none"></div>
		<div class="text-center mb-8 relative z-10">
			<div class="inline-flex items-center justify-center p-3 bg-blue-950/60 border border-blue-500 text-blue-400 rounded-md mb-4 shadow-[0_0_15px_rgba(59,130,246,0.4)]">
				<svg class="w-8 h-8 text-blue-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 10V3L4 14h7v7l9-11h-7z"></path></svg>
			</div>
			<h1 class="text-xl font-bold tracking-tight text-gray-900 dark:text-white mb-1">پـنـل زئــوس - وضعیت اشتراک</h1>
			<p id="display-username" class="text-sm font-bold text-blue-500 tracking-wide font-mono mb-2"></p>
			<p id="display-flag" class="text-2xl font-bold tracking-wide mb-3" style="display:none;"></p>
			<div id="live-connections-badge" style="display: none !important;">
				<span class="w-2 h-2 rounded-full bg-green-600 animate-pulse"></span>
				<span id="live-connections-text" dir="rtl">۰ دستگاه متصل</span>
			</div>
		</div>
		<div id="status-card" class="mb-6 rounded-md p-4 text-center border font-bold relative z-10 transition duration-300">
			<span id="status-text" class="text-sm">در حال بارگذاری وضعیت...</span>
		</div>
		<div class="grid grid-cols-2 gap-3 mb-8 relative z-10">
			<div class="bg-white/40 dark:bg-zinc-900/30 border border-gray-200 dark:border-amoled-border rounded-md p-3 shadow-sm flex flex-col justify-between">
				<div class="flex justify-between items-center mb-2">
					<span class="text-[10px] font-semibold text-gray-600 dark:text-zinc-400 flex items-center gap-1">
						<svg class="w-3.5 h-3.5 text-blue-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 11H5m14 0a2 2 0 012 2v6a2 2 0 01-2 2H5a2 2 0 01-2-2v-6a2 2 0 012-2m14 0V9a2 2 0 00-2-2M5 11V9a2 2 0 012-2m0 0V5a2 2 0 012-2h6a2 2 0 012 2v2M7 7h10"></path></svg>
						حجم مصرفی
					</span>
					<span id="volume-pct" class="text-[10px] font-bold text-gray-800 dark:text-zinc-200">۰٪</span>
				</div>
				<div class="w-full bg-gray-200 dark:bg-zinc-800 rounded-full h-1.5 overflow-hidden mb-2">
					<div id="volume-progress" class="h-1.5 rounded-full transition-all duration-1000" style="width: 0%"></div>
				</div>
				<div class="flex justify-between text-[9px] text-gray-500 dark:text-zinc-400 font-medium">
					<span id="used-vol" class="font-bold text-gray-800 dark:text-zinc-200" dir="ltr">-</span>
					<span id="limit-vol" class="font-bold text-gray-800 dark:text-zinc-200" dir="ltr">-</span>
				</div>
			</div>
			<div class="bg-white/40 dark:bg-zinc-900/30 border border-gray-200 dark:border-amoled-border rounded-md p-3 shadow-sm flex flex-col justify-between">
				<div class="flex justify-between items-center mb-2">
					<span class="text-[10px] font-semibold text-gray-600 dark:text-zinc-400 flex items-center gap-1">
						<svg class="w-3.5 h-3.5 text-purple-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z"></path></svg>
						زمان باقی‌مانده
					</span>
					<span id="expiry-pct" class="text-[10px] font-bold text-gray-800 dark:text-zinc-200">۰٪</span>
				</div>
				<div class="w-full bg-gray-200 dark:bg-zinc-800 rounded-full h-1.5 overflow-hidden mb-2 flex justify-end">
					<div id="expiry-progress" class="h-1.5 rounded-full transition-all duration-1000" style="width: 0%"></div>
				</div>
				<div class="flex justify-between text-[9px] text-gray-500 dark:text-zinc-400 font-medium">
					<span id="days-remaining" class="font-bold text-gray-800 dark:text-zinc-200" dir="rtl">-</span>
					<span id="total-days" class="font-bold text-gray-800 dark:text-zinc-200" dir="rtl">-</span>
				</div>
			</div>
			<div class="bg-white/40 dark:bg-zinc-900/30 border border-gray-200 dark:border-amoled-border rounded-md p-3 shadow-sm flex flex-col justify-between">
				<div class="flex justify-between items-center mb-2">
					<span class="text-[10px] font-semibold text-gray-600 dark:text-zinc-400 flex items-center gap-1">
						<svg class="w-3.5 h-3.5 text-green-600" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 10V3L4 14h7v7l9-11h-7z"></path></svg>
						ریکوئست‌ها
					</span>
					<span id="req-pct" class="text-[10px] font-bold text-gray-800 dark:text-zinc-200">۰٪</span>
				</div>
				<div class="w-full bg-gray-200 dark:bg-zinc-800 rounded-full h-1.5 overflow-hidden mb-2">
					<div id="req-progress" class="h-1.5 rounded-full transition-all duration-1000" style="width: 0%"></div>
				</div>
				<div class="flex justify-between text-[9px] text-gray-500 dark:text-zinc-400 font-medium">
					<span id="used-req" class="font-bold text-gray-800 dark:text-zinc-200" dir="ltr">-</span>
					<span id="limit-req" class="font-bold text-gray-800 dark:text-zinc-200" dir="ltr">-</span>
				</div>
			</div>
			<div class="bg-white/40 dark:bg-zinc-900/30 border border-gray-200 dark:border-amoled-border rounded-md p-3 shadow-sm flex flex-col justify-between">
				<div class="flex justify-between items-center mb-2">
					<span class="text-[10px] font-semibold text-gray-600 dark:text-zinc-400 flex items-center gap-1">
						<svg class="w-3.5 h-3.5 text-sky-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0zm6 3a2 2 0 11-4 0 2 2 0 014 0zM7 10a2 2 0 11-4 0 2 2 0 014 0z"></path></svg>
						دستگاه متصل
					</span>
					<span id="online-pct" class="text-[10px] font-bold text-gray-800 dark:text-zinc-200">۰٪</span>
				</div>
				<div class="w-full bg-gray-200 dark:bg-zinc-800 rounded-full h-1.5 overflow-hidden mb-2">
					<div id="online-progress" class="h-1.5 rounded-full transition-all duration-1000" style="width: 0%"></div>
				</div>
				<div class="flex justify-between text-[9px] text-gray-500 dark:text-zinc-400 font-medium">
					<span id="online-count" class="font-bold text-gray-800 dark:text-zinc-200" dir="ltr">۰</span>
					<span id="limit-online" class="font-bold text-gray-800 dark:text-zinc-200" dir="ltr">-</span>
				</div>
			</div>
		</div>
		<div class="border-t border-gray-100 dark:border-zinc-800 pt-6 relative z-10">
			<h2 class="text-sm font-bold mb-4 flex items-center gap-2">
				<svg class="w-4 h-4 text-green-600" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z"></path></svg>
				دریافت کـانفـیگ و اشتراک‌ها
			</h2>
			<div class="space-y-3">
				<button onclick="copyTextSub()" class="w-full flex justify-between items-center px-4 py-3 bg-white dark:bg-amoled-card border border-gray-200 dark:border-amoled-border hover:border-indigo-500 dark:hover:border-indigo-500 rounded-md text-xs font-medium transition shadow-sm">
					<span class="flex items-center gap-2"><svg class="w-4 h-4 text-indigo-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1"></path></svg> کپی لینک ساب‌اسکریپشن متنی</span>
					<span class="text-indigo-500">کپی</span>
				</button>
				<button onclick="showSubQr()" class="w-full flex justify-between items-center px-4 py-3 bg-white dark:bg-amoled-card border border-gray-200 dark:border-amoled-border hover:border-amber-500 dark:hover:border-amber-500 rounded-md text-xs font-medium transition shadow-sm">
					<span class="flex items-center gap-2"><svg class="w-4 h-4 text-amber-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 4v1m6 11h2m-6 0h-2v4m0-11v3m0 0h.01M12 12h4.01M16 20h4M4 12h4m12 0h.01M5 8h2a1 1 0 001-1V5a1 1 0 00-1-1H5a1 1 0 00-1 1v2a1 1 0 001 1zm14 0h2a1 1 0 001-1V5a1 1 0 00-1-1h-2a1 1 0 00-1 1v2a1 1 0 001 1zM5 19h2a1 1 0 001-1v-2a1 1 0 00-1-1H5a1 1 0 00-1 1v2a1 1 0 001 1z"></path></svg> دریافت کیوآر کد ساب</span>
					<span class="text-amber-500">نمایش</span>
				</button>
				<button onclick="copyvIeesConfig()" class="w-full flex justify-between items-center px-4 py-3 bg-white dark:bg-amoled-card border border-gray-200 dark:border-amoled-border hover:border-blue-500 dark:hover:border-blue-500 rounded-md text-xs font-medium transition shadow-sm">
					<span class="flex items-center gap-2"><svg class="w-4 h-4 text-blue-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 10V3L4 14h7v7l9-11h-7z"></path></svg> کپی کـانفـیگ vIees (مستقیم)</span>
					<span class="text-blue-500">کپی</span>
				</button>
				<button onclick="copySingboxSub()" class="w-full flex justify-between items-center px-4 py-3 bg-white dark:bg-amoled-card border border-gray-200 dark:border-amoled-border hover:border-purple-500 dark:hover:border-purple-500 rounded-md text-xs font-medium transition shadow-sm">
					<span class="flex items-center gap-2"><svg class="w-4 h-4 text-purple-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 6h16M4 12h16M4 18h7"></path></svg> کپی لینک ساب Sing-box</span>
					<span class="text-purple-500">کپی</span>
				</button>
				<button onclick="showSingboxQr()" class="w-full flex justify-between items-center px-4 py-3 bg-white dark:bg-amoled-card border border-gray-200 dark:border-amoled-border hover:border-purple-500 dark:hover:border-purple-500 rounded-md text-xs font-medium transition shadow-sm">
					<span class="flex items-center gap-2"><svg class="w-4 h-4 text-purple-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 4v1m6 11h2m-6 0h-2v4m0-11v3m0 0h.01M12 12h4.01M16 20h4M4 12h4m12 0h.01M5 8h2a1 1 0 001-1V5a1 1 0 00-1-1H5a1 1 0 00-1 1v2a1 1 0 001 1zm14 0h2a1 1 0 001-1V5a1 1 0 00-1-1h-2a1 1 0 00-1 1v2a1 1 0 001 1zM5 19h2a1 1 0 001-1v-2a1 1 0 00-1-1H5a1 1 0 00-1 1v2a1 1 0 001 1z"></path></svg> دریافت کیوآر کد Sing-box</span>
					<span class="text-purple-500">نمایش</span>
				</button>
			</div>
		</div>
		<div class="border-t border-gray-100 dark:border-zinc-800 pt-6 mt-6 relative z-10 w-full">
			<button onclick="document.getElementById('software-downloads-content').classList.toggle('hidden'); document.getElementById('software-downloads-icon').classList.toggle('rotate-180');" class="w-full flex items-center justify-between text-sm font-bold mb-4 cursor-pointer focus:outline-none">
				<div class="flex items-center gap-2">
					<svg class="w-4 h-4 text-pink-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"></path></svg>
					<span>دانلود نرم افزار ها</span>
				</div>
				<svg id="software-downloads-icon" class="w-4 h-4 text-gray-500 transition-transform duration-300" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7"></path></svg>
			</button>
			<div id="software-downloads-content" class="hidden grid grid-cols-1 sm:grid-cols-3 gap-3">
				<!-- Android -->
				<div class="bg-green-50/50 dark:bg-green-950/20 border border-green-200/50 dark:border-green-800/30 rounded-md p-2.5">
					<div class="flex items-center gap-1.5 mb-2.5 text-green-700 dark:text-green-500 font-bold text-[11px]">
						<svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="currentColor"><path d="M17.523 15.3414c-.5511 0-.9993-.4486-.9993-.9997s.4482-.9993.9993-.9993c.5511 0 .9993.4482.9993.9993.0004.5511-.4482.9997-.9993.9997m-11.046 0c-.5511 0-.9993-.4486-.9993-.9997s.4482-.9993.9993-.9993c.5511 0 .9993.4482.9993.9993 0 .5511-.4482.9997-.9993.9997m11.4045-6.02L19.695 6.183c.1568-.2716.0637-.6182-.2079-.7754-.2716-.1564-.6183-.0633-.775.2082l-1.8584 3.2185c-1.3853-.6328-2.9697-.9881-4.6644-.9881-1.6946 0-3.279.3553-4.664.9881L5.6664 5.6158c-.1567-.2715-.5038-.3646-.775-.2082-.2716.1572-.3647.5038-.2079.7754l1.8136 3.1385C2.963 11.2384 1.1571 14.5422 1 18.4234h22c-.1572-3.8812-1.963-7.185-5.4955-9.102"/></svg>
						اندروید
					</div>
					<div class="flex flex-col gap-1.5">
						<a href="https://github.com/2dust/v2rayNG/releases/latest" target="_blank" class="flex justify-between items-center bg-white dark:bg-amoled-card border border-gray-100 dark:border-zinc-800 px-2 py-1.5 rounded text-[10px] font-semibold text-gray-700 dark:text-zinc-300 hover:border-green-400 dark:hover:border-green-500 transition shadow-sm"><span>v2rayNG</span><span class="text-green-500 text-[12px]">📥</span></a>
						<a href="https://github.com/Happ-proxy/happ-android/releases/latest/download/Happ.apk" target="_blank" class="flex justify-between items-center bg-white dark:bg-amoled-card border border-gray-100 dark:border-zinc-800 px-2 py-1.5 rounded text-[10px] font-semibold text-gray-700 dark:text-zinc-300 hover:border-green-400 dark:hover:border-green-500 transition shadow-sm"><span>happ</span><span class="text-green-500 text-[12px]">📥</span></a>
						<a href="https://github.com/hiddify/hiddify-app/releases/latest/download/Hiddify-Android-universal.apk" target="_blank" class="flex justify-between items-center bg-white dark:bg-amoled-card border border-gray-100 dark:border-zinc-800 px-2 py-1.5 rounded text-[10px] font-semibold text-gray-700 dark:text-zinc-300 hover:border-green-400 dark:hover:border-green-500 transition shadow-sm"><span>Hiddify</span><span class="text-green-500 text-[12px]">📥</span></a>
						<a href="https://play.google.com/store/apps/details?id=com.napsternetlabs.napsternetv" target="_blank" class="flex justify-between items-center bg-white dark:bg-amoled-card border border-gray-100 dark:border-zinc-800 px-2 py-1.5 rounded text-[10px] font-semibold text-gray-700 dark:text-zinc-300 hover:border-green-400 dark:hover:border-green-500 transition shadow-sm"><span>Npv Tunnel</span><span class="text-green-500 text-[12px]">📥</span></a>
						<a href="https://play.google.com/store/apps/details?id=dev.hexasoftware.v2box" target="_blank" class="flex justify-between items-center bg-white dark:bg-amoled-card border border-gray-100 dark:border-zinc-800 px-2 py-1.5 rounded text-[10px] font-semibold text-gray-700 dark:text-zinc-300 hover:border-green-400 dark:hover:border-green-500 transition shadow-sm"><span>V2Box</span><span class="text-green-500 text-[12px]">📥</span></a>
						<a href="https://github.com/KaringX/karing/releases/latest" target="_blank" class="flex justify-between items-center bg-white dark:bg-amoled-card border border-gray-100 dark:border-zinc-800 px-2 py-1.5 rounded text-[10px] font-semibold text-gray-700 dark:text-zinc-300 hover:border-green-400 dark:hover:border-green-500 transition shadow-sm"><span>Karing</span><span class="text-green-500 text-[12px]">📥</span></a>
						<a href="https://github.com/ExclaveNetwork/Exclave/releases/latest" target="_blank" class="flex justify-between items-center bg-white dark:bg-amoled-card border border-gray-100 dark:border-zinc-800 px-2 py-1.5 rounded text-[10px] font-semibold text-gray-700 dark:text-zinc-300 hover:border-green-400 dark:hover:border-green-500 transition shadow-sm"><span>Exclave</span><span class="text-green-500 text-[12px]">📥</span></a>
					</div>
				</div>
				<!-- Windows -->
				<div class="bg-blue-50/50 dark:bg-blue-950/20 border border-blue-200/50 dark:border-blue-800/30 rounded-md p-2.5">
					<div class="flex items-center gap-1.5 mb-2.5 text-blue-700 dark:text-blue-500 font-bold text-[11px]">
						<svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="currentColor"><path d="M0 3.449L9.75 2.1v9.451H0m10.949-9.602L24 0v11.4H10.949M0 12.6h9.75v9.451L0 20.699M10.949 12.6H24V24l-13.051-1.801"/></svg>
						ویندوز
					</div>
					<div class="flex flex-col gap-1.5">
						<a href="https://github.com/2dust/v2rayN/releases/latest/download/v2rayN-windows-64.zip" target="_blank" class="flex justify-between items-center bg-white dark:bg-amoled-card border border-gray-100 dark:border-zinc-800 px-2 py-1.5 rounded text-[10px] font-semibold text-gray-700 dark:text-zinc-300 hover:border-blue-400 dark:hover:border-blue-500 transition shadow-sm"><span>v2rayN</span><span class="text-blue-500 text-[12px]">📥</span></a>
						<a href="https://github.com/Happ-proxy/happ-desktop/releases/latest/download/setup-Happ.x64.exe" target="_blank" class="flex justify-between items-center bg-white dark:bg-amoled-card border border-gray-100 dark:border-zinc-800 px-2 py-1.5 rounded text-[10px] font-semibold text-gray-700 dark:text-zinc-300 hover:border-blue-400 dark:hover:border-blue-500 transition shadow-sm"><span>happ</span><span class="text-blue-500 text-[12px]">📥</span></a>
						<a href="https://github.com/hiddify/hiddify-app/releases/latest/download/Hiddify-Windows-Setup-x64.exe" target="_blank" class="flex justify-between items-center bg-white dark:bg-amoled-card border border-gray-100 dark:border-zinc-800 px-2 py-1.5 rounded text-[10px] font-semibold text-gray-700 dark:text-zinc-300 hover:border-blue-400 dark:hover:border-blue-500 transition shadow-sm"><span>Hiddify</span><span class="text-blue-500 text-[12px]">📥</span></a>
						<a href="https://github.com/KaringX/karing/releases/latest" target="_blank" class="flex justify-between items-center bg-white dark:bg-amoled-card border border-gray-100 dark:border-zinc-800 px-2 py-1.5 rounded text-[10px] font-semibold text-gray-700 dark:text-zinc-300 hover:border-blue-400 dark:hover:border-blue-500 transition shadow-sm"><span>Karing</span><span class="text-blue-500 text-[12px]">📥</span></a>
					</div>
				</div>
				<!-- iOS -->
				<div class="bg-gray-50/50 dark:bg-zinc-800/30 border border-gray-200/50 dark:border-gray-700/50 rounded-md p-2.5">
					<div class="flex items-center gap-1.5 mb-2.5 text-gray-700 dark:text-gray-300 font-bold text-[11px]">
						<svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="currentColor"><path d="M17.05 20.28c-.98.95-2.05.8-3.08.35-1.09-.46-2.09-.48-3.24 0-1.44.62-2.2.44-3.06-.35C2.79 15.25 3.51 7.59 9.05 7.31c1.35.07 2.29.74 3.08.8 1.18-.24 2.31-.93 3.57-.84 1.51.05 2.95.72 3.88 1.84-3.46 2.06-2.89 6.18.54 7.42-.85 1.58-1.54 2.82-3.07 3.75zM12.03 7.25c-.15-2.23 1.66-4.07 3.74-4.25.29 2.58-2.34 4.5-3.74 4.25z"/></svg>
						آیفون
					</div>
					<div class="flex flex-col gap-1.5">
						<a href="https://apps.apple.com/us/app/v2box-v2ray-client/id6446814690" target="_blank" class="flex justify-between items-center bg-white dark:bg-amoled-card border border-gray-100 dark:border-zinc-800 px-2 py-1.5 rounded text-[10px] font-semibold text-gray-700 dark:text-zinc-300 hover:border-gray-400 dark:hover:border-gray-500 transition shadow-sm"><span>V2Box</span><span class="text-gray-500 text-[12px]">📥</span></a>
						<a href="https://apps.apple.com/us/app/streisand/id6450534064" target="_blank" class="flex justify-between items-center bg-white dark:bg-amoled-card border border-gray-100 dark:border-zinc-800 px-2 py-1.5 rounded text-[10px] font-semibold text-gray-700 dark:text-zinc-300 hover:border-gray-400 dark:hover:border-gray-500 transition shadow-sm"><span>Streisand</span><span class="text-gray-500 text-[12px]">📥</span></a>
						<a href="https://apps.apple.com/us/app/npv-tunnel/id1629465476" target="_blank" class="flex justify-between items-center bg-white dark:bg-amoled-card border border-gray-100 dark:border-zinc-800 px-2 py-1.5 rounded text-[10px] font-semibold text-gray-700 dark:text-zinc-300 hover:border-gray-400 dark:hover:border-gray-500 transition shadow-sm"><span>NapsternetV</span><span class="text-gray-500 text-[12px]">📥</span></a>
						<a href="https://apps.apple.com/us/app/happ-proxy-utility/id6504287215" target="_blank" class="flex justify-between items-center bg-white dark:bg-amoled-card border border-gray-100 dark:border-zinc-800 px-2 py-1.5 rounded text-[10px] font-semibold text-gray-700 dark:text-zinc-300 hover:border-gray-400 dark:hover:border-gray-500 transition shadow-sm"><span>happ</span><span class="text-gray-500 text-[12px]">📥</span></a>
						<a href="https://apps.apple.com/us/app/hiddify-proxy-vpn/id6596777532" target="_blank" class="flex justify-between items-center bg-white dark:bg-amoled-card border border-gray-100 dark:border-zinc-800 px-2 py-1.5 rounded text-[10px] font-semibold text-gray-700 dark:text-zinc-300 hover:border-gray-400 dark:hover:border-gray-500 transition shadow-sm"><span>Hiddify</span><span class="text-gray-500 text-[12px]">📥</span></a>
					</div>
				</div>
			</div>
		</div>
	</div>
<div id="qr-modal" class="fixed inset-0 z-[110] flex items-center justify-center p-4 bg-black/70 opacity-0 pointer-events-none transition-opacity duration-200 ease-out">
	<div id="qr-modal-card" class="w-full max-w-sm bg-white dark:bg-amoled-card border border-gray-200 dark:border-amoled-border rounded-md shadow-2xl p-6 transform transition-all scale-95 opacity-0 duration-200 text-center">
		<div class="flex justify-between items-center mb-4">
			<h3 class="text-lg font-bold text-gray-900 dark:text-white">QR Code</h3>
			<button onclick="toggleQrModal(false)" class="p-1.5 rounded-md bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/50 text-red-600 dark:text-red-500 hover:bg-red-100 dark:hover:bg-red-900/50 transition-all duration-200 shadow-sm">
				<svg class="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"></path></svg>
			</button>
		</div>
		<div class="flex justify-center bg-gray-100 dark:bg-amoled-bg p-4 rounded-md mb-4 border border-gray-200 dark:border-zinc-800">
			<div id="qrcode-container"></div>
		</div>
		<button onclick="downloadQrCode()" class="w-full py-2.5 bg-transparent border-2 border-green-600 text-green-700 hover:bg-green-900/20 hover:text-green-800 dark:border-green-500 dark:text-green-500 dark:hover:bg-green-900/40 dark:hover:text-green-400 font-bold rounded-md text-sm transition duration-200 shadow-sm flex items-center justify-center gap-2">
			<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"></path></svg>
			دانلود تصویر QR
		</button>
	</div>
</div>
<div class="flex flex-col gap-4 mt-6 relative z-10">
	<div class="flex flex-wrap items-center gap-3 sm:gap-4 justify-center">
		<a href="https://github.com/aaaaaaaaaa" target="_blank" class="flex items-center gap-2 px-4 py-2 bg-white dark:bg-amoled-card border border-gray-200 dark:border-amoled-border rounded-full shadow-sm hover:shadow-md transition text-sm font-bold text-gray-700 dark:text-zinc-300 hover:text-black dark:hover:text-white group">
			<svg class="w-5 h-5 group-hover:scale-110 transition" viewBox="0 0 24 24" fill="currentColor">
				<path fill-rule="evenodd" clip-rule="evenodd" d="M12 2C6.477 2 2 6.477 2 12c0 4.42 2.87 8.17 6.84 9.5.5.08.66-.23.66-.5v-1.69c-2.77.6-3.36-1.34-3.36-1.34-.46-1.16-1.11-1.47-1.11-1.47-.91-.62.07-.6.07-.6 1 .07 1.53 1.03 1.53 1.03.87 1.52 2.34 1.07 2.91.83.09-.65.35-1.09.63-1.34-2.22-.25-4.55-1.11-4.55-4.92 0-1.11.38-2 1.03-2.71-.1-.25-.45-1.29.1-2.64 0 0 .84-.27 2.75 1.02.79-.22 1.65-.33 2.5-.33.85 0 1.71.11 2.5.33 1.91-1.29 2.75-1.02 2.75-1.02.55 1.35.2 2.39.1 2.64.65.71 1.03 1.6 1.03 2.71 0 3.82-2.34 4.66-4.57 4.91.36.31.69.92.69 1.85V21c0 .27.16.59.67.5C19.14 20.16 22 16.42 22 12A10 10 0 0012 2z"/>
			</svg>
			گیت‌هاب
		</a>
		<a href="https://t.me/aaaaaaaaaa" target="_blank" class="flex items-center gap-2 px-4 py-2 bg-white dark:bg-amoled-card border border-gray-200 dark:border-amoled-border rounded-full shadow-sm hover:shadow-md transition text-sm font-bold text-gray-700 dark:text-zinc-300 hover:text-sky-500 dark:hover:text-sky-400 group">
			<svg class="w-5 h-5 text-sky-500 group-hover:scale-110 transition" viewBox="0 0 24 24" fill="currentColor">
				<path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm4.64 6.8c-.15 1.58-.8 5.42-1.13 7.19-.14.75-.42 1-.68 1.03-.58.05-1.02-.38-1.58-.75-.88-.58-1.38-.94-2.23-1.5-.99-.65-.35-1.01.22-1.59.15-.15 2.71-2.48 2.76-2.69a.2.2 0 00-.05-.18c-.06-.05-.14-.03-.21-.02-.09.02-1.49.94-4.22 2.79-.4.27-.76.41-1.08.4-.36-.01-1.04-.2-1.55-.37-.63-.2-1.12-.31-1.08-.66.02-.18.27-.36.74-.55 2.92-1.27 4.86-2.11 5.83-2.51 2.78-1.16 3.35-1.36 3.73-1.37.08 0 .27.02.39.12.1.08.13.19.14.27-.01.06.01.24 0 .24z"/>
			</svg>
			aaaaaaaaaa@
		</a>
	</div>
	<div class="flex flex-wrap items-center gap-3 sm:gap-4 justify-center">
		<a href="https://t.me/aaaaaaaaaa_BOT" target="_blank" class="flex items-center gap-2 px-4 py-2 bg-white dark:bg-amoled-card border border-gray-200 dark:border-amoled-border rounded-full shadow-sm hover:shadow-md transition text-sm font-bold text-amber-600 dark:text-amber-400 hover:text-amber-500 dark:hover:text-amber-300 group">
			<svg class="w-5 h-5 text-amber-500 dark:text-amber-400 group-hover:scale-110 transition" fill="none" stroke="currentColor" stroke-width="2.5" viewBox="0 0 24 24">
				<path stroke-linecap="round" stroke-linejoin="round" d="M13 10V3L4 14h7v7l9-11h-7z"/>
			</svg>
			ساخت رایگان پـنـل
		</a>
		<a href="https://donatonion.ir-aaaaaaa.workers.dev" target="_blank" class="flex items-center gap-2 px-4 py-2 bg-white dark:bg-amoled-card border border-gray-200 dark:border-amoled-border rounded-full shadow-sm hover:shadow-md transition text-sm font-bold text-red-600 dark:text-red-400 hover:text-red-500 dark:hover:text-red-300 group">
			<svg class="w-5 h-5 text-red-500 dark:text-red-400 group-hover:scale-110 transition" fill="currentColor" viewBox="0 0 24 24">
				<path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3 9.24 3 10.91 3.81 12 5.08 13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/>
			</svg>
			دونیت
		</a>
	</div>
</div>
${COMMON_TOAST_HTML}
	<script>
		/* {{USER_DATA_PLACEHOLDER}} */
		${COMMON_TOAST_JS}
		function getHost() {
			return window.location.host;
		}
		
		function getvIeesLink() {
			return ((window.statusUser && window.statusUser.links) || []).join('\\n');
		}
		function copyvIeesConfig() {
			navigator.clipboard.writeText(getvIeesLink()).then(() => alert('✅ کـانفـیگ vIees با موفقیت کپی شد!'));
		}
		function copyTextSub() {
			const link = window.location.protocol + '//' + getHost() + '/sub/' + encodeURIComponent(window.statusUser.sub_token || window.statusUser.username);
			navigator.clipboard.writeText(link).then(() => alert('✅ لینک ساب متنی کپی شد!'));
		}
		function copySingboxSub() {
			const link = window.location.protocol + '//' + getHost() + '/singbox/' + encodeURIComponent(window.statusUser.sub_token || window.statusUser.username);
			navigator.clipboard.writeText(link).then(() => alert('✅ لینک ساب Sing-box کپی شد!'));
		}
		function toggleQrModal(show, text) {
			const modal = document.getElementById('qr-modal');
			const card = document.getElementById('qr-modal-card');
			const container = document.getElementById('qrcode-container');
			if (show) {
				container.innerHTML = '';
				const isDark = document.documentElement.classList.contains('dark');
				const qrCode = new QRCodeStyling({
					width: 220,
					height: 220,
					data: text,
					margin: 5,
					qrOptions: { errorCorrectionLevel: 'M' },
					dotsOptions: {
						color: isDark ? "#bfdbfe" : "#1e3a8a",
						type: "rounded"
					},
					backgroundOptions: {
						color: isDark ? "#0f172a" : "#ffffff"
					},
					cornersSquareOptions: {
						color: isDark ? "#60a5fa" : "#1e40af",
						type: "extra-rounded"
					},
					cornersDotOptions: {
						color: isDark ? "#60a5fa" : "#1d4ed8",
						type: "dot"
					}
				});
				qrCode.append(container);
				modal.classList.remove('opacity-0', 'pointer-events-none');
				modal.classList.add('opacity-100', 'pointer-events-auto');
				card.classList.remove('opacity-0', 'scale-95');
				card.classList.add('opacity-100', 'scale-100');
			} else {
				modal.classList.remove('opacity-100', 'pointer-events-auto');
				modal.classList.add('opacity-0', 'pointer-events-none');
				card.classList.remove('opacity-100', 'scale-100');
				card.classList.add('opacity-0', 'scale-95');
			}
		}
		function downloadQrCode() {
			const container = document.getElementById('qrcode-container');
			if (!container) return;
			const canvas = container.querySelector('canvas');
			const img = container.querySelector('img');
			let dataUrl = '';
			if (canvas) {
				dataUrl = canvas.toDataURL("image/png");
			} else if (img && img.src) {
				dataUrl = img.src;
			}
			if (!dataUrl) {
				alert('⚠️ تصویر QR برای دانلود یافت نشد!');
				return;
			}
			const downloadAnchor = document.createElement('a');
			downloadAnchor.href = dataUrl;
			downloadAnchor.download = "alis_qrcode_" + Date.now() + ".png";
			document.body.appendChild(downloadAnchor);
			downloadAnchor.click();
			downloadAnchor.remove();
		}
		function showSubQr() {
			const link = window.location.protocol + '//' + getHost() + '/sub/' + encodeURIComponent(window.statusUser.sub_token || window.statusUser.username);
			toggleQrModal(true, link);
		}
		function showSingboxQr() {
			const link = window.location.protocol + '//' + getHost() + '/singbox/' + encodeURIComponent(window.statusUser.sub_token || window.statusUser.username);
			toggleQrModal(true, link);
		}
		/* پرچم‌ها به‌صورت SVG نمایش داده می‌شوند تا روی ویندوز (که فونت پرچم ندارد) هم درست دیده شوند. */
		function getFlagEmoji(countryCode) {
			if (!countryCode) return '<span class="alis-flag-globe">🌐</span>';
			const cc = String(countryCode).toLowerCase().replace(/[^a-z]/g, '');
			if (cc.length !== 2) return '<span class="alis-flag-globe">🌐</span>';
			return '<span class="fi fi-' + cc + ' alis-flag" title="' + cc.toUpperCase() + '"></span>';
		}
		/* نسخه متنی (emoji) برای استفاده داخل URL/remark لینک VLESS */
		function getFlagEmojiText(countryCode) {
			if (!countryCode) return '🌐';
			const cc = String(countryCode).toUpperCase().replace(/[^A-Z]/g, '');
			if (cc.length !== 2) return '🌐';
			try {
				return String.fromCodePoint(...cc.split('').map(char => 127397 + char.charCodeAt(0)));
			} catch (e) {
				return '🌐';
			}
		}
		document.addEventListener('DOMContentLoaded', () => {
			const u = window.statusUser;
			if (!u) return;
			const limit = u.ip_limit !== undefined ? u.ip_limit : u.max_connections;
			document.getElementById('display-username').innerText = u.username;
const flagContainer = document.getElementById('display-flag');
	if (u.user_proxy_iata) {
		const flag = getFlagEmoji(u.user_proxy_iata);
		flagContainer.innerHTML = flag + " " + u.user_proxy_iata.toUpperCase();
		flagContainer.style.display = 'block';
} else if (u.user_socks5 || u.user_proxy_ip) {
	flagContainer.style.display = 'block';
	let proxyList = [];
	try {
		if (u.user_socks5 && u.user_socks5.trim().startsWith("[")) {
			proxyList = JSON.parse(u.user_socks5);
		} else {
			proxyList = [u.user_socks5 || u.user_proxy_ip];
		}
	} catch(e) {
		proxyList = [u.user_socks5 || u.user_proxy_ip];
	}
	let initialFlags = proxyList.map(item => {
		let targetProxy = typeof item === 'object' && item !== null ? item.proxy : item;
		let targetCountry = typeof item === 'object' && item !== null ? item.country : null;
		if (targetCountry) return getFlagEmoji(targetCountry);
		try {
			const proxyFlagCache = JSON.parse(localStorage.getItem('proxy_flag_cache_v2') || '{}');
			/* کش همیشه کد کشور (۲ حرف) را ذخیره می‌کند */
			const cached = proxyFlagCache[targetProxy];
			if (cached && typeof cached === 'string' && /^[a-zA-Z]{2}$/.test(cached)) return getFlagEmoji(cached);
		} catch(e) {}
		return '⏳';
	});
	flagContainer.innerHTML = initialFlags.join(' ');
	Promise.all(proxyList.map((item, index) => {
		let targetProxy = typeof item === 'object' && item !== null ? item.proxy : item;
		let targetCountry = typeof item === 'object' && item !== null ? item.country : null;
		if (targetCountry) return Promise.resolve(getFlagEmoji(targetCountry));
		try {
			const proxyFlagCache = JSON.parse(localStorage.getItem('proxy_flag_cache_v2') || '{}');
			const cached = proxyFlagCache[targetProxy];
			if (cached && typeof cached === 'string' && /^[a-zA-Z]{2}$/.test(cached)) return Promise.resolve(getFlagEmoji(cached));
		} catch(e) {}
		return fetch('/api/test-proxy', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ proxy: targetProxy })
		})
		.then(res => res.json())
		.then(data => {
			if (data.success && data.country) {
				const flagSvg = getFlagEmoji(data.country);
				try {
					const cache = JSON.parse(localStorage.getItem('proxy_flag_cache_v2') || '{}');
					/* کد کشور را کش می‌کنیم تا هم برای UI (SVG) و هم remark (text) قابل استفاده باشد */
					cache[targetProxy] = data.country.toUpperCase();
					localStorage.setItem('proxy_flag_cache_v2', JSON.stringify(cache));
				} catch(e) {}
				return flagSvg;
			}
			return '<span class="alis-flag-globe">🌐</span>';
		})
		.catch(() => '<span class="alis-flag-globe">🌐</span>');
	})).then(flags => {
		flagContainer.innerHTML = flags.join(' ');
	});
}
			const badge = document.getElementById('live-connections-badge');
			badge.classList.remove('hidden');
			if (u.online_count && u.online_count > 0) {
				document.getElementById('live-connections-text').innerText = u.online_count + (limit ? '/' + limit : '') + ' دستگاه متصل';
				badge.className = 'inline-flex items-center gap-1.5 px-3 py-1 bg-green-600/10 border border-green-600/20 text-green-600 rounded-full text-xs font-bold shadow-sm';
				badge.querySelector('span.w-2').className = 'w-2 h-2 rounded-full bg-green-600 animate-pulse';
			} else {
				document.getElementById('live-connections-text').innerText = '۰ دستگاه متصل';
				badge.className = 'inline-flex items-center gap-1.5 px-3 py-1 bg-gray-500/10 border border-gray-500/20 text-gray-500 dark:text-zinc-400 rounded-full text-xs font-bold shadow-sm';
				badge.querySelector('span.w-2').className = 'w-2 h-2 rounded-full bg-gray-500';
			}
			const usedGb = u.used_gb || 0;
			const limitGb = u.limit_gb;
			const formattedUsed = usedGb < 1 ? (usedGb * 1024).toFixed(0) + ' MB' : usedGb.toFixed(2) + ' GB';
			document.getElementById('used-vol').innerText = formattedUsed;
			let isVolumeExpired = false;
			if (limitGb) {
				document.getElementById('limit-vol').innerText = limitGb + ' GB';
				const pct = Math.min((usedGb / limitGb) * 100, 100);
				document.getElementById('volume-pct').innerText = pct.toFixed(0) + '٪';
				document.getElementById('volume-progress').style.width = pct + '%';
				const hue = 120 - (pct * 1.2);
				document.getElementById('volume-progress').style.backgroundColor = 'hsl(' + hue + ', 80%, 45%)';
				if (usedGb >= limitGb) isVolumeExpired = true;
			} else {
				document.getElementById('limit-vol').innerText = 'نامحدود';
				document.getElementById('volume-pct').innerText = '۰٪';
				document.getElementById('volume-progress').style.width = '100%';
				document.getElementById('volume-progress').style.backgroundColor = '#3b82f6';
			}
			let daysRemaining = 'نامحدود';
			let totalDays = 'نامحدود';
			let isTimeExpired = false;
			if (u.expiry_days) {
				totalDays = u.expiry_days + ' روز';
				if (u.created_at) {
					const created = new Date(u.created_at);
					const expiryDate = u.first_connection_time ? new Date(u.first_connection_time + u.expiry_days * 24 * 60 * 60 * 1000) : new Date(created.getTime() + u.expiry_days * 24 * 60 * 60 * 1000);
					const diffDays = Math.ceil((expiryDate - new Date()) / (1000 * 60 * 60 * 24));
					daysRemaining = diffDays > 0 ? diffDays : 0;
					const pct = Math.max(0, Math.min(100, (daysRemaining / u.expiry_days) * 100));
					document.getElementById('expiry-pct').innerText = pct.toFixed(0) + '٪';
					document.getElementById('expiry-progress').style.width = pct + '%';
					const hue = pct * 1.2;
					document.getElementById('expiry-progress').style.backgroundColor = 'hsl(' + hue + ', 80%, 45%)';
					if (new Date() > expiryDate) isTimeExpired = true;
				}
			} else {
				document.getElementById('expiry-pct').innerText = '۰٪';
				document.getElementById('expiry-progress').style.width = '100%';
				document.getElementById('expiry-progress').style.backgroundColor = '#3b82f6';
			}
			document.getElementById('days-remaining').innerText = daysRemaining === 'نامحدود' ? 'نامحدود' : daysRemaining + ' روز';
			document.getElementById('total-days').innerText = totalDays;
			const usedReq = u.used_req || 0;
			const limitReq = u.limit_req;
			document.getElementById('used-req').innerText = usedReq.toLocaleString();
			let isReqExpired = false;
			if (limitReq) {
				document.getElementById('limit-req').innerText = limitReq.toLocaleString();
				const rPct = Math.min((usedReq / limitReq) * 100, 100);
				document.getElementById('req-pct').innerText = rPct.toFixed(0) + '٪';
				document.getElementById('req-progress').style.width = rPct + '%';
				const rHue = 120 - (rPct * 1.2);
				document.getElementById('req-progress').style.backgroundColor = 'hsl(' + rHue + ', 80%, 45%)';
				if (usedReq >= limitReq) isReqExpired = true;
			} else {
				document.getElementById('limit-req').innerText = 'نامحدود';
				document.getElementById('req-pct').innerText = '۰٪';
				document.getElementById('req-progress').style.width = '100%';
				document.getElementById('req-progress').style.backgroundColor = '#3b82f6';
			}
			const onlineCount = u.online_count || 0;
			document.getElementById('online-count').innerText = onlineCount;
			if (limit) {
				document.getElementById('limit-online').innerText = limit;
				const oPct = Math.min((onlineCount / limit) * 100, 100);
				document.getElementById('online-pct').innerText = oPct.toFixed(0) + '٪';
				document.getElementById('online-progress').style.width = oPct + '%';
				const oHue = 120 - (oPct * 1.2);
				document.getElementById('online-progress').style.backgroundColor = 'hsl(' + oHue + ', 80%, 45%)';
			} else {
				document.getElementById('limit-online').innerText = 'نامحدود';
				document.getElementById('online-pct').innerText = '۰٪';
				document.getElementById('online-progress').style.width = '100%';
				document.getElementById('online-progress').style.backgroundColor = onlineCount > 0 ? '#16a34a' : '#9ca3af'; 
			}
			const statusCard = document.getElementById('status-card');
			const statusText = document.getElementById('status-text');
			if (u.is_active === 0) {
				statusCard.className = 'mb-6 rounded-md p-4 text-center border font-bold relative z-10 bg-red-500/10 border-red-500/30 text-red-500 shadow-md shadow-red-500/5';
				statusCard.style.boxShadow = 'inset 0 0 12px rgba(239, 68, 68, 0.1)';
				statusText.innerText = '❌ وضعیت اشتراک: غیرفعال / مسدود دستی';
			} else if (isVolumeExpired || isReqExpired || isTimeExpired) {
				statusCard.className = 'mb-6 rounded-md p-4 text-center border font-bold relative z-10 bg-yellow-500/10 border-yellow-500/30 text-yellow-500 shadow-md shadow-yellow-500/5';
				if (isVolumeExpired) statusText.innerText = '⚠️ وضعیت اشتراک: تمام شدن حجم مجاز';
				else if (isReqExpired) statusText.innerText = '📈 وضعیت اشتراک: تمام شدن ریکوئست مجاز';
				else if (isTimeExpired) statusText.innerText = '⏳ وضعیت اشتراک: منقضی شده (پایان زمان اعتبار)';
			} else {
				statusCard.className = 'mb-6 rounded-md p-4 text-center border font-bold relative z-10 bg-green-600/10 border-green-600/30 text-green-600 shadow-md shadow-green-600/5';
				statusText.innerText = '✅ وضعیت اشتراک: فعال و متصل';
			}
		});
		window.addEventListener('click', (e) => {
			if (e.target.id === 'qr-modal') toggleQrModal(false);
		});
	</script>
	${COMMON_WAVES_SCRIPT}
</body>
</html>`,
};
