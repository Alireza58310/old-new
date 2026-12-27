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
	const ss = t.includes("shadowsocks");
	const vless = t.includes("vl" + "e" + "ss") || (!trojan && !ss);
	return { vless, trojan, ss };
}
function normPrefix(p) {
	p = String(p || "").trim().replace(/^\/+|\/+$/g, "");
	return p ? "/" + p : "";
}
// مسیر اتصال: <پیشوند اینباند>/<کلید کاربر>/ib<شناسه>[/loc-N]  (قدیمی: /stream/<x>/<کلید کاربر>[/loc-N])
function parseConnPath(pathname) {
	const segs = String(pathname || "").split("/").filter(Boolean);
	const ibIdx = segs.findIndex((x) => /^ib\d+$/.test(x));
	if (ibIdx >= 1) return { ibId: parseInt(segs[ibIdx].slice(2), 10) || 0, userKey: segs[ibIdx - 1].toLowerCase(), prefix: normPrefix(segs.slice(0, ibIdx - 1).join("/")) };
	if (segs[0] === "stream" && segs.length >= 3) return { ibId: 0, userKey: segs[2].toLowerCase(), prefix: "/stream/" + segs[1] };
	return { ibId: 0, userKey: "", prefix: "" };
}
function validUsername(n) {
	const t = String(n === null || n === undefined ? "" : n);
	return t.length > 0 && Array.from(t).length <= 64 && t === t.trim() && !/[\u0000-\u001f\u007f\/\\?#%]/.test(t);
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
	"user_proxy_iata", "ws_path", "ws_host", "sni", "address", "alpn", "pin_sha256", "verify_name", "sockopt", "dns_server", "bypass_ir", "allow_quic", "network", "xh_mode", "xh_extra", "path_rotate_min", "daily_on", "daily_limit_gb", "daily_window_h", "daily_reset_min", "daily_tz",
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
	list = list.filter((r) => !r.exclude_sub);
	const max = parseInt(user.max_inbounds) || 0;
	if (max > 0) list = list.slice(0, max);
	return list;
}
// مسیر اتصال: /stream/<پیشوند>/<کلید کاربر>[/ib<شناسه اینباند>][/loc-N]
async function resolveInboundForConn(env, user, request) {
	let ibId = 0;
	let pp = null;
	try {
		pp = parseConnPath(new URL(request.url).pathname);
		ibId = pp.ibId;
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
	// پیشوند مسیر باید همون Path اینباند باشه (یا پیشوند قدیمیِ /stream/x برای لینک‌های ساب‌های قبلی)
	if (pp) {
		const okPrefix = pp.prefix === normPrefix(ib.ws_path)
			|| /^\/stream\/[^\/]+$/.test(pp.prefix)
			|| (ib.ws_path_prev && pp.prefix === normPrefix(ib.ws_path_prev) && Date.now() - (ib.path_rotated_at || 0) < 12 * 3600 * 1000);
		if (!okPrefix) return { eff: user, ibId, denied: true };
	}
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
		if (!n || Array.from(n).length > 60) return bad("نام اینباند باید بین ۱ تا ۶۰ کاراکتر باشد");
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
	for (const f of ["block_porn", "block_ads", "user_ipv6_enabled", "enable_direct", "auto_rotate_ip", "exclude_sub", "bypass_ir", "allow_quic"]) {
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
	const hostOk = (x) => !x || /^[A-Za-z0-9.:\-\[\]]{1,253}$/.test(x);
	for (const [k, label] of [["ws_host", "Host"], ["sni", "SNI"], ["address", "Address"], ["verify_name", "Verify Peer Cert By Name"]]) {
		if (b[k] === undefined) continue;
		const x = String(b[k] === null ? "" : b[k]).trim();
		if (!hostOk(x)) return bad(label + " نامعتبره (فقط دامنه یا آی‌پی)");
		v[k] = x || null;
	}
	if (b.ws_path !== undefined) {
		const x = String(b.ws_path === null ? "" : b.ws_path).trim();
		if (x && !/^\/?[A-Za-z0-9._~\-\/]{1,80}$/.test(x)) return bad("Path نامعتبره (فقط حروف انگلیسی، عدد و - _ . /)");
		const np = normPrefix(x);
		if (np.split("/").some((sg) => /^ib\d+$/.test(sg) || sg === "..")) return bad("Path نامعتبره");
		v.ws_path = np || null;
	}
	if (b.alpn !== undefined) {
		const x = String(b.alpn === null ? "" : b.alpn).replace(/\s+/g, "");
		if (x && !x.split(",").every((t) => ["h3", "h2", "http/1.1"].includes(t))) return bad("ALPN فقط می‌تونه h3 ، h2 و http/1.1 باشه");
		v.alpn = x || null;
	}
	if (b.pin_sha256 !== undefined) {
		const raw = String(b.pin_sha256 === null ? "" : b.pin_sha256);
		const toks = raw.split(/[,\s;]+/).map((t) => t.replace(/^sha-?256[:=\/]?/i, "").replace(/[:\-]/g, "").toLowerCase()).filter(Boolean);
		if (toks.some((t) => !/^[0-9a-f]{64}$/.test(t))) return bad("Pinned Peer Cert: هر هش باید ۶۴ رقم hex باشه (چندتا با کاما جدا کن؛ فرمت دوره‌دار AA:BB:... هم قبوله)");
		v.pin_sha256 = toks.length ? Array.from(new Set(toks)).join(",") : null;
	}
	if (b.network !== undefined) {
		const x = String(b.network || "ws").toLowerCase();
		if (!["ws", "xhttp"].includes(x)) return bad("Transmission فقط ws یا xhttp می‌تونه باشه");
		v.network = x;
	}
	if (b.xh_mode !== undefined) {
		const x = String(b.xh_mode || "stream-one");
		if (!["auto", "packet-up", "stream-up", "stream-one"].includes(x)) return bad("XHTTP mode نامعتبره");
		v.xh_mode = x;
	}
	if (b.xh_extra !== undefined) {
		let o = b.xh_extra;
		if (typeof o === "string") { try { o = JSON.parse(o); } catch (e) { o = null; } }
		if (!o || typeof o !== "object") v.xh_extra = null;
		else {
			const rng = (x) => { x = String(x === undefined || x === null ? "" : x).trim(); return /^\d{1,9}(-\d{1,9})?$/.test(x) ? x : ""; };
			const o2 = { scMaxEachPostBytes: rng(o.scMaxEachPostBytes), scMinPostsIntervalMs: rng(o.scMinPostsIntervalMs), xPaddingBytes: rng(o.xPaddingBytes), noSSEHeader: o.noSSEHeader ? 1 : 0, noGRPCHeader: o.noGRPCHeader ? 1 : 0, obfs: o.obfs ? 1 : 0, xmux: {} };
			const xm = o.xmux && typeof o.xmux === "object" ? o.xmux : {};
			for (const k of ["maxConcurrency", "maxConnections", "cMaxReuseTimes", "hMaxRequestTimes", "hMaxReusableSecs", "hKeepAlivePeriod"]) o2.xmux[k] = rng(xm[k]);
			v.xh_extra = JSON.stringify(o2);
		}
	}
	if (b.path_rotate_min !== undefined) v.path_rotate_min = Math.min(5256000, Math.max(0, parseInt(b.path_rotate_min, 10) || 0));
	if (b.dns_server !== undefined) {
		const x = String(b.dns_server === null ? "" : b.dns_server).trim();
		if (x && !/^(?:(?:https|tls|udp|tcp):\/\/)?[A-Za-z0-9.:\/_?=&%\[\]-]{3,200}$/.test(x)) return bad("آدرس DNS نامعتبره (IP یا آدرس DoH مثل https://dns.google/dns-query)");
		v.dns_server = x || null;
	}
	if (b.sockopt !== undefined) {
		let o = b.sockopt;
		if (typeof o === "string") { try { o = JSON.parse(o); } catch (e) { o = null; } }
		if (o && typeof o === "object" && (o.tfo || o.mptcp || parseInt(o.mark, 10) > 0)) v.sockopt = JSON.stringify({ tfo: o.tfo ? 1 : 0, mptcp: o.mptcp ? 1 : 0, mark: Math.max(0, parseInt(o.mark, 10) || 0) });
		else v.sockopt = null;
	}
	if (b.rotate_time !== undefined) v.rotate_time = Math.max(0, parseInt(b.rotate_time, 10) || 0);
	if (b.ip_operator !== undefined) v.ip_operator = String(b.ip_operator || "all").slice(0, 60);
	if (b.ip_count !== undefined) v.ip_count = Math.min(500, Math.max(1, parseInt(b.ip_count, 10) || 15));
	if (b.sort_order !== undefined) v.sort_order = parseInt(b.sort_order, 10) || 0;
	if (b.auto_rotate_user_proxy !== undefined) v.auto_rotate_user_proxy = 0;
	Object.assign(v, dailyFields(b));
	return { v };
}
function normalizeConnectionType(protocols, connectionType, fallback) {
	let list = [];
	if (Array.isArray(protocols)) list = protocols;
	else if (typeof connectionType === "string" && connectionType) list = connectionType.split(",");
	const allowed = ["vl" + "e" + "ss", "trojan", "shadowsocks"];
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
		await env.DB.prepare("UPDATE users SET created_at = CURRENT_TIMESTAMP, first_connection_time = NULL, used_gb = 0, used_req = 0, is_active = 1 WHERE auto_renew = 1 AND expiry_days > 0 AND ? >= (COALESCE(first_connection_time, CAST(strftime('%s', created_at) AS INTEGER) * 1000) + expiry_days * 86400000)").bind(now).run();
		await env.DB.prepare(`UPDATE users SET used_req = 0, is_active = 1, last_reset_req_time = ? WHERE auto_reset_req_days > 0 AND ? >= (last_reset_req_time + (auto_reset_req_days * 86400000))`).bind(todayUtc, todayUtc).run();
	} catch (e) {}
}
let localLastIpRotateCheck = 0;
async function rotateInboundPaths(env) {
	const now = Date.now();
	const { results } = await env.DB.prepare("SELECT id, ws_path, path_rotate_min, path_rotated_at FROM inbounds WHERE is_active = 1 AND path_rotate_min > 0 AND ws_path IS NOT NULL AND ws_path != ''").all();
	let changed = false;
	for (const r of results || []) {
		const last = r.path_rotated_at || 0;
		if (last === 0) {
			await env.DB.prepare("UPDATE inbounds SET path_rotated_at = ? WHERE id = ?").bind(now, r.id).run();
			continue;
		}
		if (now - last < r.path_rotate_min * 60000) continue;
		const np = "/" + Array.from(crypto.getRandomValues(new Uint8Array(4))).map((x) => x.toString(16).padStart(2, "0")).join("");
		await env.DB.prepare("UPDATE inbounds SET ws_path_prev = ws_path, ws_path = ?, path_rotated_at = ? WHERE id = ?").bind(np, now, r.id).run();
		changed = true;
	}
	if (changed) INBOUND_CACHE.clear();
}
async function checkAutoRotates(env, ctx) {
	const now = Date.now();
	if (now - localLastIpRotateCheck < 60000) return;
	try { await rotateInboundPaths(env); } catch (e) {}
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
const PANEL_APP = {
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
			if (isXhttpPost(request, url)) {
				return await handleXhttpPost(request, env, ctx);
			}
			if (Router.isSubscriptionPath(url.pathname)) {
				return await Router.handleSubscription(url, env, request);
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
			const isHome = url.pathname === "/" || url.pathname === "/index.html";
			return new Response(isHome ? HTML_TEMPLATES.nginx : HTML_TEMPLATES.lost, {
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
			if (new URL(request.url).pathname.endsWith("/ss")) return await handleShadowsocks(env, storedData, ctx, request);
			return handlevIees(env, storedData, ctx, request);
		} catch (e) {
			return new Response("Internal Server Error", { status: 500 });
		}
	},
	async handleSubscription(url, env, request) {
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
			if (user.hwid_limit > 0 && request) {
				const hw = (request.headers.get("x-hwid") || request.headers.get("x-device-id") || "").trim().slice(0, 128);
				if (hw) {
					try {
						const ex = await env.DB.prepare("SELECT id FROM user_hwids WHERE username = ? AND hwid = ?").bind(user.username, hw).first();
						if (ex) {
							await env.DB.prepare("UPDATE user_hwids SET last_seen = ? WHERE id = ?").bind(Date.now(), ex.id).run();
						} else {
							const c = await env.DB.prepare("SELECT COUNT(*) AS c FROM user_hwids WHERE username = ?").bind(user.username).first();
							if ((c ? c.c : 0) >= user.hwid_limit) return new Response("Device limit reached", { status: 403 });
							await env.DB.prepare("INSERT INTO user_hwids (username, hwid, ua, first_seen, last_seen) VALUES (?, ?, ?, ?, ?)").bind(user.username, hw, (request.headers.get("user-agent") || "").slice(0, 200), Date.now(), Date.now()).run();
						}
					} catch (e) {}
				}
			}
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
						status_look: await env.DB.prepare("SELECT value FROM settings WHERE key = 'status_look'").first().then((r) => JSON.parse(r.value)).catch(() => ({})),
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
					return J({ inbounds: (results || []).map((r) => ({ ...r, ...dailyInfo(r), user_count: (counts[r.id] || 0) + allCount })) });
				}
				if (request.method === "POST") {
					const body = await readJsonBody(request);
					if (body.name === undefined || !String(body.name).trim()) return J({ error: "نام اینباند اجباری است" }, 400);
					const full = Object.assign({ is_active: 1, protocols: ["vl" + "e" + "ss"], port: "443", fingerprint: "chrome", frag_len: "", frag_int: "", enable_direct: 1, user_ipv6_enabled: 1, daily_on: 1, daily_limit_gb: 7.6, daily_window_h: 24, daily_reset_min: 225, daily_tz: 210, ws_path: "/" + Array.from(crypto.getRandomValues(new Uint8Array(4))).map((x) => x.toString(16).padStart(2, "0")).join("") }, body);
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
						} else if (body.reset_action === "hwid") {
							await env.DB.prepare("DELETE FROM user_hwids WHERE username = ?").bind(username).run();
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
						if (!validUsername(nn)) return J({ error: "نام کاربری جدید غیرمجاز است (حداکثر ۶۴ کاراکتر؛ / \\ ? # % مجاز نیستن)" }, 400);
						if ((allRows || []).some((r) => r.username.toLowerCase() === nn.toLowerCase())) return J({ error: "این نام کاربری از قبل وجود دارد" }, 400);
						try { await env.DB.prepare("UPDATE user_hwids SET username = ? WHERE username = ?").bind(nn, username).run(); } catch (e) {}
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
							if (!/^[0-9A-Za-z]{1,32}$/.test(w) || /^ib\d+$/i.test(w)) return J({ error: "Path فقط می‌تونه حروف انگلیسی و عدد باشه (حداکثر ۳۲ کاراکتر)" }, 400);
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
					if (body.group_name !== undefined) set("group_name", String(body.group_name || "").trim().slice(0, 60) || null);
					if (body.hwid_limit !== undefined) set("hwid_limit", numOrNull(body.hwid_limit, true) || 0);
					if (body.auto_renew !== undefined) set("auto_renew", body.auto_renew ? 1 : 0);
					if (body.host_override !== undefined) {
						const ho = String(body.host_override || "").trim();
						if (ho && !/^[A-Za-z0-9.-]{1,253}$/.test(ho)) return J({ error: "Host Override نامعتبره (فقط دامنه)" }, 400);
						set("host_override", ho || null);
					}
					if (typeof body.sub_token === "string" && body.sub_token.trim() && body.sub_token.trim() !== cur.sub_token) {
						const st = body.sub_token.trim();
						if (!/^[A-Za-z0-9_-]{4,64}$/.test(st)) return J({ error: "Subscription ID فقط حروف انگلیسی، عدد، - و _ (۴ تا ۶۴ کاراکتر)" }, 400);
						const dupTok = await env.DB.prepare("SELECT username FROM users WHERE sub_token = ? AND username != ?").bind(st, username).first();
						if (dupTok) return J({ error: "این Subscription ID برای کاربر دیگه‌ای استفاده شده" }, 400);
						set("sub_token", st);
					}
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
					try { await env.DB.prepare("DELETE FROM user_hwids WHERE username = ?").bind(username).run(); } catch (e) {}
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
						let hwCounts = {};
						try {
							const hw = await env.DB.prepare("SELECT username, COUNT(*) AS c FROM user_hwids GROUP BY username").all();
							for (const r of hw.results || []) hwCounts[r.username] = r.c;
						} catch (e) {}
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
								hwid_count: hwCounts[user.username] || 0,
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
					if (!validUsername(username)) return J({ error: "نام کاربری غیرمجاز است (حداکثر ۶۴ کاراکتر؛ / \\ ? # % مجاز نیستن)" }, 400);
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
						if (!/^[0-9A-Za-z]{1,32}$/.test(finalPath) || /^ib\d+$/i.test(finalPath)) return J({ error: "Path فقط می‌تونه حروف انگلیسی و عدد باشه (حداکثر ۳۲ کاراکتر)" }, 400);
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
					let finalSub = typeof b.sub_token === "string" ? b.sub_token.trim() : "";
					if (finalSub) {
						if (!/^[A-Za-z0-9_-]{4,64}$/.test(finalSub)) return J({ error: "Subscription ID فقط حروف انگلیسی، عدد، - و _ (۴ تا ۶۴ کاراکتر)" }, 400);
						if (await env.DB.prepare("SELECT 1 AS x FROM users WHERE sub_token = ?").bind(finalSub).first()) return J({ error: "این Subscription ID قبلاً استفاده شده" }, 400);
					} else {
						finalSub = Array.from(crypto.getRandomValues(new Uint8Array(12))).map((x) => x.toString(16).padStart(2, "0")).join("");
					}
					const ipLimit = numOrNull(b.ip_limit, true) || null;
					const todayUtc = Math.floor(Date.now() / 86400000) * 86400000;
					const usedGb = parseFloat(b.used_gb);
					const usedReq = parseInt(b.used_req, 10);
					const isActive = b.is_active === undefined ? 1 : (parseInt(b.is_active, 10) === 0 ? 0 : 1);
					try {
						await env.DB.prepare("INSERT INTO users (username, uuid, password, path_key, trojan_hash, limit_gb, expiry_days, limit_req, ip_limit, max_connections, used_gb, used_req, created_at, is_active, start_on_first_connect, auto_reset_vol_days, auto_reset_req_days, last_reset_vol_time, last_reset_req_time, inbound_ids, max_inbounds, note, group_name, hwid_limit, auto_renew, host_override, sub_token, connection_type, tls, port, fingerprint) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'vl' || 'e' || 'ss', 'on', '443', 'unsafe')")
							.bind(username, finalUuid, finalPass, finalPath, sha224Pure(finalPass), numOrNull(b.limit_gb, false) || null, numOrNull(b.expiry_days, true) || null, numOrNull(b.limit_req, true) || null, ipLimit, ipLimit,
								!isNaN(usedGb) ? usedGb : 0, !isNaN(usedReq) ? usedReq : 0, b.created_at || new Date().toISOString(), isActive, b.start_on_first_connect ? 1 : 0,
								numOrNull(b.auto_reset_vol_days, true) || 0, numOrNull(b.auto_reset_req_days, true) || 0, todayUtc, todayUtc, inboundIds, numOrNull(b.max_inbounds, true) || 0, String(b.note || "").slice(0, 300) || null, String(b.group_name || "").trim().slice(0, 60) || null, numOrNull(b.hwid_limit, true) || 0, b.auto_renew ? 1 : 0, (/^[A-Za-z0-9.-]{1,253}$/.test(String(b.host_override || "").trim()) ? String(b.host_override).trim() : null), finalSub)
							.run();
						return J({ success: true });
					} catch (err) {
						return J({ error: err.message }, 500);
					}
				}
			}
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
async function ensureInboundColumns(db) {
	const cols = [["ws_path", "TEXT"], ["ws_host", "TEXT"], ["sni", "TEXT"], ["address", "TEXT"], ["alpn", "TEXT"], ["pin_sha256", "TEXT"], ["verify_name", "TEXT"], ["sockopt", "TEXT"], ["exclude_sub", "INTEGER DEFAULT 0"], ["dns_server", "TEXT"], ["bypass_ir", "INTEGER DEFAULT 0"], ["allow_quic", "INTEGER DEFAULT 0"], ["network", "TEXT DEFAULT 'ws'"], ["xh_mode", "TEXT"], ["xh_extra", "TEXT"], ["path_rotate_min", "INTEGER DEFAULT 0"], ["path_rotated_at", "INTEGER DEFAULT 0"], ["ws_path_prev", "TEXT"], ["daily_on", "INTEGER DEFAULT 0"], ["daily_limit_gb", "REAL DEFAULT 7.6"], ["daily_window_h", "INTEGER DEFAULT 24"], ["daily_reset_min", "INTEGER DEFAULT 225"], ["daily_tz", "INTEGER DEFAULT 210"], ["daily_window_start", "INTEGER DEFAULT 0"], ["daily_used_gb", "REAL DEFAULT 0"]];
	const r = await db.prepare("PRAGMA table_info(inbounds)").all();
	const have = new Set(((r && r.results) || []).map((x) => x.name));
	for (const [n, d] of cols) {
		if (!have.has(n)) {
			try { await db.prepare("ALTER TABLE inbounds ADD COLUMN " + n + " " + d).run(); } catch (e) {}
		}
	}
	return !have.has("ws_path");
}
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
const SCHEMA_VERSION = "10";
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
					{ name: "group_name", def: "TEXT DEFAULT NULL" },
					{ name: "hwid_limit", def: "INTEGER DEFAULT 0" },
					{ name: "auto_renew", def: "INTEGER DEFAULT 0" },
					{ name: "host_override", def: "TEXT DEFAULT NULL" },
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
			let wsAdded = false;
			try {
				wsAdded = await ensureInboundColumns(db);
			} catch (e) {}
			try {
				await db.prepare("CREATE TABLE IF NOT EXISTS user_hwids (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT, hwid TEXT, ua TEXT, first_seen INTEGER, last_seen INTEGER, UNIQUE(username, hwid))").run();
			} catch (e) {}
			try {
				await db.prepare("UPDATE users SET sub_token = lower(hex(randomblob(12))) WHERE sub_token IS NULL OR sub_token = ''").run();
			} catch (e) {}
			let groupedN = 0;
			try {
				groupedN = await groupLegacyUsersIntoInbounds(db);
			} catch (e) {}
			try {
				// فقط برای اینباندهای تازه‌مهاجرت‌شده یا وقتی ستون Path تازه ساخته شده؛ اینباندی که عمداً بدون Path ذخیره شده دست نمی‌خوره
				if (wsAdded || groupedN > 0) await db.prepare("UPDATE inbounds SET ws_path = '/' || lower(hex(randomblob(4))) WHERE ws_path IS NULL OR ws_path = ''").run();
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
	if (!ib.id) return "/stream/aaaaaaaaaa/" + getUserPathKey(user);
	return normPrefix(ib.ws_path) + "/" + getUserPathKey(user) + "/ib" + ib.id;
}
function inboundIpsPorts(eff, host) {
	let ips = [eff.address || host];
	if (eff.ips) {
		const parsed = String(eff.ips).split("\n").map((ip) => ip.trim()).filter((ip) => ip.length > 0);
		if (parsed.length > 0) ips = parsed;
	}
	const ports = String(eff.port || "443").split(",").map((p) => p.trim()).filter((p) => p.length > 0);
	return { ips, ports };
}
function parseSockopt(eff) {
	try {
		const o = eff.sockopt ? JSON.parse(eff.sockopt) : null;
		if (!o || typeof o !== "object") return null;
		const r = {};
		if (o.tfo) r.tcp_fast_open = true;
		if (o.mptcp) r.tcp_multi_path = true;
		if (parseInt(o.mark, 10) > 0) r.routing_mark = parseInt(o.mark, 10);
		return Object.keys(r).length ? r : null;
	} catch (e) {
		return null;
	}
}
// ===== سهمیه‌ی روزانه =====
function dailyWindow(u, now) {
	const tz = Number.isFinite(Number(u.daily_tz)) && u.daily_tz !== null ? Number(u.daily_tz) : 210;
	const resetMin = u.daily_reset_min === null || u.daily_reset_min === undefined ? 225 : Number(u.daily_reset_min);
	const w = Math.min(24, Math.max(1, Number(u.daily_window_h) || 24)) * 3600000;
	const local = now + tz * 60000;
	let anchor = Math.floor(local / 86400000) * 86400000 + resetMin * 60000;
	if (anchor > local) anchor -= 86400000;
	const start = anchor + Math.floor((local - anchor) / w) * w;
	const end = Math.min(start + w, anchor + 86400000);
	return { start: start - tz * 60000, end: end - tz * 60000 };
}
const IB_PENDING = new Map();
const IB_FLUSHED_AT = new Map();
const IB_ROWS = new Map();
function dailyInfo(ib) {
	const win = dailyWindow(ib, Date.now());
	const saved = Number(ib.daily_window_start) === win.start ? Number(ib.daily_used_gb) || 0 : 0;
	return { daily_used_gb: saved + (IB_PENDING.get(Number(ib.id)) || 0) / 1073741824, daily_start: win.start, daily_resets_at: win.end };
}
async function dailyRow(env, id) {
	let hit = IB_ROWS.get(id);
	if (!hit || Date.now() - hit.t > 10000) {
		const row = await env.DB.prepare("SELECT id, daily_on, daily_limit_gb, daily_window_h, daily_reset_min, daily_tz, daily_window_start, daily_used_gb FROM inbounds WHERE id = ?").bind(id).first();
		hit = { t: Date.now(), row };
		IB_ROWS.set(id, hit);
	}
	return hit.row;
}
async function flushInbound(env, id) {
	const bytes = IB_PENDING.get(id) || 0;
	if (!id || bytes <= 0) return;
	IB_PENDING.set(id, 0);
	IB_FLUSHED_AT.set(id, Date.now());
	try {
		const row = await dailyRow(env, id);
		if (!row) return;
		const start = dailyWindow(row, Date.now()).start;
		const gb = bytes / 1073741824;
		await env.DB.prepare("UPDATE inbounds SET daily_used_gb = CASE WHEN daily_window_start = ? THEN COALESCE(daily_used_gb, 0) + ? ELSE ? END, daily_window_start = ? WHERE id = ?").bind(start, gb, gb, start, id).run();
		IB_ROWS.delete(id);
	} catch (e) {
		IB_PENDING.set(id, (IB_PENDING.get(id) || 0) + bytes);
	}
}
async function dailyExceeded(env, ibId) {
	const id = Number(ibId) || 0;
	if (!id) return false;
	try {
		const row = await dailyRow(env, id);
		if (!row || row.daily_on !== 1 || !(row.daily_limit_gb > 0)) return false;
		return dailyInfo(row).daily_used_gb >= row.daily_limit_gb;
	} catch (e) {
		return false;
	}
}
function dailyFields(b) {
	const out = {};
	const num = (v, min, max, int) => { const n = int ? parseInt(v, 10) : parseFloat(v); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : null; };
	if (b.daily_on !== undefined) out.daily_on = b.daily_on ? 1 : 0;
	const map = { daily_limit_gb: [0.01, 1000000, false], daily_window_h: [1, 24, true], daily_reset_min: [0, 1439, true], daily_tz: [-840, 840, true] };
	for (const k of Object.keys(map)) {
		if (b[k] === undefined) continue;
		const n = num(b[k], map[k][0], map[k][1], map[k][2]);
		if (n !== null) out[k] = n;
	}
	return out;
}
// بدون binding به اسم XH فقط stream-one کار می‌کنه
let XH_READY = false;
function xhttpLink(user, eff, o) {
	let x = {};
	try { x = eff.xh_extra ? JSON.parse(eff.xh_extra) : {}; } catch (e) {}
	const mode = XH_READY ? eff.xh_mode || "stream-one" : "stream-one";
	const num = (v) => (/^\d+$/.test(v) ? Number(v) : v);
	const extra = { mode };
	for (const k of ["scMaxEachPostBytes", "scMinPostsIntervalMs", "xPaddingBytes"]) if (x[k]) extra[k] = x[k];
	const xmux = {};
	for (const [k, v] of Object.entries(x.xmux || {})) if (v !== "") xmux[k] = num(v);
	if (xmux.maxConnections) delete xmux.maxConcurrency;
	if (Object.keys(xmux).length) extra.xmux = xmux;
	if (x.noSSEHeader) extra.noSSEHeader = true;
	if (x.noGRPCHeader && XH_READY) extra.noGRPCHeader = true;
	if (x.obfs === 1) {
		const meta = getXhttpPaddingMeta(user.uuid);
		Object.assign(extra, { xPaddingObfsMode: true, xPaddingMethod: "tokenish", xPaddingPlacement: "queryInHeader", xPaddingHeader: meta.header, xPaddingKey: meta.key });
	}
	return "vl" + "ess://" + user.uuid + "@" + o.ip + ":" + o.portStr + "?mode=" + mode + "&path=" + o.path + "&security=" + o.tlsVal + "&encryption=none&host=" + o.hostHdr + "&fp=" + o.fp + "&type=xhttp&sni=" + o.sniVal + o.frag + "&extra=" + encodeURIComponent(JSON.stringify(extra)) + "#" + encodeURIComponent(o.remark);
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
		const hostHdr = user.host_override || eff.ws_host || host;
		const sniVal = user.host_override || eff.sni || host;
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
			const remark = tagPrefix + " | " + flagEmoji + " | " + ib.name + (ib.name === user.username ? "" : " | " + user.username);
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
					if (isTlsPort) {
						if (eff.alpn) userFrag += "&alpn=" + encodeURIComponent(eff.alpn);
						if (eff.pin_sha256) userFrag += "&pcs=" + encodeURIComponent(String(eff.pin_sha256).replace(/\s+/g, ""));
						if (eff.verify_name) userFrag += "&vcn=" + encodeURIComponent(eff.verify_name);
					}
					if (eff.network === "xhttp") {
						if (protoFlags.vless) links.push(xhttpLink(user, eff, { ip, portStr, tlsVal, hostHdr, sniVal, fp, path: currentDynPath, frag: userFrag, remark }));
						continue;
					}
					if (protoFlags.vless) links.push("vl" + "e" + "ss://" + user.uuid + "@" + ip + ":" + portStr + "?path=" + currentDynPath + "&security=" + tlsVal + "&encryption=none&insecure=0&host=" + hostHdr + "&fp=" + fp + "&type=ws&allowInsecure=0&sni=" + sniVal + userFrag + "#" + encodeURIComponent(remark));
					if (protoFlags.trojan) links.push("trojan://" + encodeURIComponent(trojanPass) + "@" + ip + ":" + portStr + "?security=" + tlsVal + "&type=ws&host=" + hostHdr + "&path=" + currentDynPath + "&sni=" + sniVal + "&fp=" + fp + userFrag + "#" + encodeURIComponent(remark + " (Trojan)"));
					if (protoFlags.ss) {
						const cred = btoa(String.fromCharCode(...new TextEncoder().encode("aes-256-gcm:" + trojanPass))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
						const opts = "v2ray-plugin;mode=websocket;mux=0;host=" + hostHdr + ";path=" + decodeURIComponent(currentDynPath) + "/ss" + (tlsVal === "tls" ? ";tls" : "");
						links.push("ss://" + cred + "@" + ip + ":" + portStr + "/?plugin=" + encodeURIComponent(opts) + "#" + encodeURIComponent(remark + " (SS)"));
					}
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
				"Profile-Title": "base64:" + btoa(unescape(encodeURIComponent(user.username))),
				"Profile-Update-Interval": "6",
			},
		});
	},
	async generateSingbox(user, host, inbounds) {
		const outbounds = [];
		let blockPorn = false;
		let blockAds = false;
		let dnsChoice = "";
		let bypassIr = false;
		let allowQuic = false;
		for (const ib of inbounds || []) {
			const eff = applyInboundToUser(user, ib);
			if (!dnsChoice && eff.dns_server) dnsChoice = String(eff.dns_server);
			if (eff.bypass_ir === 1) bypassIr = true;
			if (eff.allow_quic === 1) allowQuic = true;
			if (eff.block_porn === 1) blockPorn = true;
			if (eff.block_ads === 1) blockAds = true;
			if (eff.network === "xhttp") continue;
			const { ips, ports } = inboundIpsPorts(eff, host);
			const fp = eff.fingerprint || "unsafe";
			const safeFp = fp === "unsafe" ? "chrome" : fp;
			const hostHdr = user.host_override || eff.ws_host || host;
			const sni = eff.tls_mask || user.host_override || eff.sni || host;
			const fragOn = !!((eff.frag_len && eff.frag_int) || eff.advanced_frag);
			const alpn = eff.alpn ? String(eff.alpn).split(",").map((x) => x.trim()).filter(Boolean) : null;
			const sock = parseSockopt(eff) || {};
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
						const tlsObj = { enabled: true, server_name: sni, insecure: false, utls: { enabled: true, fingerprint: safeFp }, ...(alpn && alpn.length ? { alpn } : {}), ...(fragOn ? { fragment: true } : {}) };
						if (protoFlags.vless) {
							const o = { type: "vless", tag: `ALIS-VLESS-${ib.id}-${ip}-${portStr}-loc${locIdx}`, server: ip, server_port: parseInt(portStr), uuid: user.uuid, packet_encoding: "xudp", transport: { type: "ws", path: currentDynPath, headers: { Host: hostHdr } }, ...sock };
							if (isTlsPort) o.tls = tlsObj;
							outbounds.push(o);
						}
						if (protoFlags.trojan) {
							const o = { type: "trojan", tag: `ALIS-Trojan-${ib.id}-${ip}-${portStr}-loc${locIdx}`, server: ip, server_port: parseInt(portStr), password: trojanPass, transport: { type: "ws", path: currentDynPath, headers: { Host: hostHdr } }, ...sock };
							if (isTlsPort) o.tls = tlsObj;
							outbounds.push(o);
						}
						if (protoFlags.ss) {
							const opts = "mode=websocket;mux=0;host=" + hostHdr + ";path=" + currentDynPath + "/ss" + (isTlsPort ? ";tls" : "");
							outbounds.push({ type: "shadowsocks", tag: `ALIS-SS-${ib.id}-${ip}-${portStr}-loc${locIdx}`, server: ip, server_port: parseInt(portStr), method: "aes-256-gcm", password: trojanPass, plugin: "v2ray-plugin", plugin_opts: opts, ...sock });
						}
					}
				}
				locIdx++;
			}
		}
		const outboundsList = outbounds.map((o) => o.tag);
		let targetDns = "udp://8.8.8.8";
		const DNS_PRESETS = { google: "https://8.8.8.8/dns-query", cloudflare: "https://1.1.1.1/dns-query", quad9: "https://9.9.9.9/dns-query", adguard: "https://94.140.14.14/dns-query" };
		if (dnsChoice) targetDns = DNS_PRESETS[dnsChoice] || (/^[a-z]+:\/\//i.test(dnsChoice) ? dnsChoice : "udp://" + dnsChoice);
		if (blockPorn && blockAds) targetDns = "udp://94.140.14.15";
		else if (blockPorn) targetDns = "udp://1.1.1.3";
		else if (blockAds) targetDns = "udp://94.140.14.14";
		// sing-box >= 1.12 dropped the old `{ address, detour }` DNS server shape (removed entirely in 1.14);
// this turns our old-style address string (bare host, "local", or a scheme:// URL) into the new
// `{ type, server, ... }` shape - see https://sing-box.sagernet.org/migration/#migrate-to-new-dns-server-formats
function dnsAddressToServer(tag, address, detour) {
	if (address === "local") return { tag, type: "local", detour };
	const m = /^([a-z0-9]+):\/\/(.+)$/i.exec(address);
	const scheme = m ? m[1].toLowerCase() : "udp";
	const type = ["tcp", "tls", "https", "quic", "h3"].includes(scheme) ? scheme : "udp";
	let server = m ? m[2] : address, path;
	if (type === "https" || type === "h3") {
		const slash = server.indexOf("/");
		if (slash !== -1) { path = server.slice(slash); server = server.slice(0, slash); }
	}
	const out = { tag, type, server, detour };
	if (path && path !== "/dns-query") out.path = path;
	return out;
}
const config = {
			log: { disabled: false, level: "info" },
			dns: { servers: [dnsAddressToServer("remote-dns", targetDns, outboundsList.length > 0 ? "proxy" : "direct"), ...(bypassIr ? [dnsAddressToServer("local-dns", "local", "direct")] : [])], ...(bypassIr ? { rules: [{ domain_suffix: [".ir"], server: "local-dns" }] } : {}), final: "remote-dns", independent_cache: true },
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
					...(allowQuic ? [] : [{ network: "udp", port: 443, action: "reject" }]),
					...(bypassIr ? [{ domain_suffix: [".ir"], outbound: "direct" }] : []),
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
// ================= XHTTP (حالت stream-one) =================
// آپلود و دانلود توی «یک» درخواست POST با بدنه‌ی استریم انجام می‌شه، پس بدون Durable Object روی ورکر کار می‌کنه.
// یه سوکت مجازی شبیه WebSocket می‌سازیم تا همون موتور اتصال (احراز، محدودیت‌ها، ترافیک، IPv6، پروکسی زنجیره‌ای) بدون تغییر استفاده بشه.
// packet-up و stream-up نیاز به نشست مشترک بین چند درخواست دارن و روی ورکر ساده قابل اجرا نیستن.
class XhttpVirtualSocket {
	constructor() {
		this.readyState = 1;
		this.binaryType = "arraybuffer";
		this._l = { message: [], close: [], error: [] };
		this._ctrl = null;
		this.readable = new ReadableStream({
			start: (c) => { this._ctrl = c; },
			cancel: () => { this._finish(); },
		});
	}
	accept() {}
	addEventListener(t, f) { (this._l[t] = this._l[t] || []).push(f); }
	send(d) {
		if (this.readyState !== 1 || !this._ctrl) return;
		try {
			const u8 = d instanceof Uint8Array ? d : d instanceof ArrayBuffer ? new Uint8Array(d) : ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : new TextEncoder().encode(String(d));
			if (u8.byteLength) this._ctrl.enqueue(u8);
		} catch (e) {}
	}
	emit(t, ev) { for (const f of this._l[t] || []) { try { f(ev); } catch (e) {} } }
	_finish() {
		if (this.readyState === 3) return;
		this.readyState = 3;
		this.emit("close", {});
	}
	close() {
		if (this.readyState === 3) return;
		try { this._ctrl && this._ctrl.close(); } catch (e) {}
		this._finish();
	}
}
function getXhttpPaddingMeta(uuidStr) {
	const u = String(uuidStr || "");
	return { header: u.slice(1, 7) || "x-alis", key: "_" + (u.slice(25, 31) || "pad001") };
}
function randomPadding(n) {
	const cs = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
	const a = crypto.getRandomValues(new Uint8Array(n));
	let o = "";
	for (let i = 0; i < n; i++) o += cs[a[i] % cs.length];
	return o;
}
// فقط ساختار مسیر (کلید کاربر + شناسه‌ی اینباند) و سالم‌بودن کاربر/اینباند توسط خود موتور اتصال بررسی می‌شه
function isXhttpPost(request, url) {
	if (request.method !== "POST" || url.pathname.startsWith("/api/")) return false;
	return parseConnPath(url.pathname).ibId > 0;
}
async function handleXhttpPost(request, env, ctx) {
	let proxyIP = "";
	try {
		const nowPx = Date.now();
		if (nowPx - PROXY_IP_CACHE.t < 20000) proxyIP = PROXY_IP_CACHE.v;
		else {
			const proxyRow = await env.DB.prepare("SELECT value FROM settings WHERE key = 'proxy_ip'").first();
			proxyIP = proxyRow && proxyRow.value ? proxyRow.value : "";
			PROXY_IP_CACHE = { t: nowPx, v: proxyIP, p: null };
		}
	} catch (e) {}
	const sock = new XhttpVirtualSocket();
	const early = await handlevIees(env, { proxy_ip: proxyIP }, ctx, request, sock);
	if (early) return early;
	(async () => {
		try {
			const reader = request.body ? request.body.getReader() : null;
			if (reader) {
				for (;;) {
					const { value, done } = await reader.read();
					if (done) break;
					if (value && value.byteLength) sock.emit("message", { data: value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) });
				}
			}
		} catch (e) {}
		sock.close();
	})();
	const headers = { "X-Accel-Buffering": "no", "Cache-Control": "no-store", "Content-Type": "application/octet-stream" };
	try {
		const pm = parseConnPath(new URL(request.url).pathname);
		const row = pm.userKey ? await env.DB.prepare("SELECT uuid FROM users WHERE lower(path_key) = ? OR uuid LIKE ?").bind(pm.userKey, "%-" + pm.userKey).first() : null;
		if (row && row.uuid) {
			const meta = getXhttpPaddingMeta(row.uuid);
			const u = new URL("https://x.invalid/");
			u.searchParams.set(meta.key, randomPadding(100 + Math.floor(Math.random() * 901)));
			headers[meta.header] = u.toString();
		}
	} catch (e) {}
	return new Response(sock.readable, { status: 200, headers });
}
// Shadowsocks (aes-256-gcm روی WebSocket): رمزگشایی می‌شه و با هدر Trojan به همون موتور اتصال داده می‌شه
async function ssMasterKey(password) {
	const pw = new TextEncoder().encode(password);
	const out = new Uint8Array(32);
	let prev = new Uint8Array(0);
	for (let i = 0; i < 32; i += 16) {
		prev = new Uint8Array(await crypto.subtle.digest("MD5", ssJoin(prev, pw)));
		out.set(prev, i);
	}
	return crypto.subtle.importKey("raw", out, "HKDF", false, ["deriveKey"]);
}
function ssJoin(a, b) {
	const o = new Uint8Array(a.length + b.length);
	o.set(a);
	o.set(b, a.length);
	return o;
}
function ssCipher(master, salt) {
	const nonce = new Uint8Array(12);
	const keyP = crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-1", salt, info: new TextEncoder().encode("ss-subkey") }, master, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
	return async (op, data) => {
		const iv = nonce.slice();
		for (let i = 0; i < 12; i++) { nonce[i]++; if (nonce[i] !== 0) break; }
		return new Uint8Array(await crypto.subtle[op]({ name: "AES-GCM", iv }, await keyP, data));
	};
}
function ssAdapter(ws, master, password) {
	const listeners = {};
	const emit = (t, e) => { for (const f of listeners[t] || []) f(e); };
	let buf = new Uint8Array(0), dec = null, need = 0, first = true, enc = null;
	let inbound = Promise.resolve(), outbound = Promise.resolve();
	const fail = () => { try { ws.close(); } catch (e) {} emit("close", {}); };
	const onData = async (chunk) => {
		buf = ssJoin(buf, chunk);
		if (!dec) {
			if (buf.length < 32) return;
			dec = ssCipher(master, buf.slice(0, 32));
			buf = buf.slice(32);
		}
		for (;;) {
			if (!need) {
				if (buf.length < 18) return;
				const l = await dec("decrypt", buf.slice(0, 18));
				need = ((l[0] << 8) | l[1]) & 0x3fff;
				buf = buf.slice(18);
			}
			if (buf.length < need + 16) return;
			let data = await dec("decrypt", buf.slice(0, need + 16));
			buf = buf.slice(need + 16);
			need = 0;
			if (first) {
				first = false;
				data = ssJoin(new TextEncoder().encode(sha224Pure(password) + "\r\n\u0001"), ssAddrThenCrlf(data));
			}
			emit("message", { data: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) });
		}
	};
	ws.addEventListener("message", (e) => {
		if (typeof e.data === "string") return fail();
		inbound = inbound.then(() => onData(new Uint8Array(e.data))).catch(fail);
	});
	ws.addEventListener("close", (e) => { inbound = inbound.then(() => emit("close", e)); });
	ws.addEventListener("error", (e) => emit("error", e));
	return {
		binaryType: "arraybuffer",
		get readyState() { return ws.readyState; },
		accept() {},
		addEventListener(t, f) { (listeners[t] = listeners[t] || []).push(f); },
		send(d) {
			const u8 = d instanceof Uint8Array ? d.slice() : new Uint8Array(d).slice();
			outbound = outbound.then(async () => {
				const parts = [];
				if (!enc) {
					const salt = crypto.getRandomValues(new Uint8Array(32));
					enc = ssCipher(master, salt);
					parts.push(salt);
				}
				for (let i = 0; i < u8.length; i += 0x3fff) {
					const piece = u8.subarray(i, i + 0x3fff);
					parts.push(await enc("encrypt", new Uint8Array([piece.length >> 8, piece.length & 255])), await enc("encrypt", piece));
				}
				ws.send(parts.reduce(ssJoin, new Uint8Array(0)));
			}).catch(fail);
		},
		close(code, reason) { outbound = outbound.then(() => ws.close(code, reason)).catch(() => {}); },
	};
}
// آدرس SS همون قالب SOCKS5 تروجانه؛ فقط بعد از پورت یه CRLF می‌خواد
function ssAddrThenCrlf(d) {
	const len = d[0] === 1 ? 7 : d[0] === 4 ? 19 : d[0] === 3 ? 4 + d[1] : 0;
	if (!len || d.length < len) throw new Error("bad ss header");
	return ssJoin(ssJoin(d.subarray(0, len), new Uint8Array([13, 10])), d.subarray(len));
}
async function handleShadowsocks(env, storedData, ctx, request) {
	const pm = parseConnPath(new URL(request.url).pathname);
	const row = pm.userKey ? await env.DB.prepare("SELECT uuid, password FROM users WHERE lower(path_key) = ? OR uuid LIKE ?").bind(pm.userKey, "%-" + pm.userKey).first() : null;
	if (!row) return new Response("Not Found", { status: 404 });
	const password = row.password || row.uuid;
	const master = await ssMasterKey(password);
	const pair = new WebSocketPair();
	const [client, server] = Object.values(pair);
	server.accept();
	server.binaryType = "arraybuffer";
	const early = await handlevIees(env, storedData, ctx, request, ssAdapter(server, master, password));
	if (early) return early;
	return new Response(null, { status: 101, webSocket: client });
}
async function handlevIees(env, storedData = null, ctx = null, request = null, injectedSock = null) {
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
	let clientSock = null;
	let serverSock = injectedSock;
	if (!serverSock) {
		const socketPair = new WebSocketPair();
		[clientSock, serverSock] = Object.values(socketPair);
	}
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
		try { connPathKey = parseConnPath(new URL(request.url).pathname).userKey; } catch (e) {}
	}
	const liveEntry = { sock: serverSock, ib: 0, id: () => validUUID, name: () => username };
	LIVE_SOCKETS.add(liveEntry);
	const dropLive = () => {
		LIVE_SOCKETS.delete(liveEntry);
		const task = flushInbound(env, Number(liveEntry.ib) || 0);
		if (ctx) ctx.waitUntil(task);
	};
	serverSock.addEventListener("close", dropLive);
	serverSock.addEventListener("error", dropLive);
	let targetDns = "8.8.4.4";
	let targetDoh = "https://cloudflare-dns.com/dns-query";
	function addBytes(bytes) {
		if (bytes <= 0) return;
		const ibNow = Number(liveEntry.ib) || 0;
		if (ibNow) {
			const pending = (IB_PENDING.get(ibNow) || 0) + bytes;
			IB_PENDING.set(ibNow, pending);
			if (pending >= 256 * 1048576 || Date.now() - (IB_FLUSHED_AT.get(ibNow) || 0) > 300000) {
				const task = flushInbound(env, ibNow);
				if (ctx) ctx.waitUntil(task);
			}
		}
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
	let lastDbCheck = Date.now();
	let lastHeavyCheck = Date.now();
	const runHeartbeat = async () => {
		if (serverSock.readyState === WebSocket.OPEN) {
			try {
				serverSock.send(new Uint8Array(0));
				if (!validUUID || !username) {
					heartbeat = setTimeout(runHeartbeat, Math.floor(Math.random() * 5000) + 20000);
					return;
				}
				if (Date.now() - lastDbCheck < 40000) {
					heartbeat = setTimeout(runHeartbeat, Math.floor(Math.random() * 5000) + 20000);
					return;
				}
				lastDbCheck = Date.now();
				if (Date.now() - lastHeavyCheck >= 120000) {
					lastHeavyCheck = Date.now();
					await flushInbound(env, Number(liveEntry.ib) || 0);
					if (await dailyExceeded(env, liveEntry.ib)) {
						clearTimeout(heartbeat);
						closeSocketQuietly(serverSock);
						return;
					}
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
					const user = await d1Retry(() => env.DB.prepare("SELECT * FROM users WHERE uuid = ?").bind(validUUID).first(), 2);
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
				const pathOk = parseConnPath(reqUrl.pathname).userKey === pathKey;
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
			if (await dailyExceeded(env, liveEntry.ib)) {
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
						s.closed.catch(() => closeSocketQuietly(serverSock));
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
				trojanPathOk = parseConnPath(rp).userKey === getUserPathKey(user).toLowerCase();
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
		if (await dailyExceeded(env, liveEntry.ib)) {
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
				s.closed.catch(() => closeSocketQuietly(serverSock));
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
	if (injectedSock) return null;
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
		await remoteSocket.readable.pipeTo(new WritableStream({
			async write(chunk) {
				hasData = true;
				if (typeof onBytes === "function") onBytes(chunk.byteLength);
				await downstreamSender.sendDirect(chunk);
			}
		}));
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
const ALIS_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#22d3ee"/><stop offset=".55" stop-color="#6366f1"/><stop offset="1" stop-color="#a855f7"/></linearGradient></defs><rect width="512" height="512" rx="128" fill="url(#g)"/><path d="M160 368 L256 128 L352 368" fill="none" stroke="#fff" stroke-width="40" stroke-linecap="round" stroke-linejoin="round"/><path d="M204 296 H308" stroke="#fff" stroke-width="40" stroke-linecap="round"/><circle cx="256" cy="104" r="28" fill="#fff" opacity=".92"/></svg>`;
const PWA_MANIFEST = JSON.stringify({
	name: "Alis Panel",
	short_name: "Alis Panel",
	description: "پنل مدیریت پیشرفته کانفیگ و کاربران علیرضا",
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
		document.documentElement.classList.add('dark');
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
				colors: { amoled: { bg: 'rgb(var(--am-bg) / <alpha-value>)', card: 'rgb(var(--am-card) / <alpha-value>)', input: 'rgb(var(--am-input) / <alpha-value>)', border: 'rgb(var(--am-border) / <alpha-value>)' } }
			}
		}
	}
</script>
<style id="alis-theme-css">
	:root{--am-bg:0 1 5;--am-card:4 9 20;--am-input:8 18 36;--am-border:16 32 64;}
	html[data-theme="oled"]{--am-bg:0 0 0;--am-card:8 8 8;--am-input:18 18 18;--am-border:38 38 38;}
	html[data-theme="slate"]{--am-bg:10 16 29;--am-card:15 23 42;--am-input:22 32 56;--am-border:36 50 80;}
	html[data-theme="dusk"]{--am-bg:21 17 16;--am-card:30 24 22;--am-input:40 32 29;--am-border:64 52 46;}
	html[data-theme="forest"]{--am-bg:4 12 9;--am-card:8 22 17;--am-input:12 32 25;--am-border:22 54 42;}
	html[data-theme="violet"]{--am-bg:9 5 18;--am-card:17 10 33;--am-input:25 15 48;--am-border:48 30 90;}
	html[data-font="system"] body,html[data-font="system"] button,html[data-font="system"] input,html[data-font="system"] select,html[data-font="system"] textarea{font-family:system-ui,-apple-system,"Segoe UI",Tahoma,sans-serif !important}
	html[data-font="tahoma"] body,html[data-font="tahoma"] button,html[data-font="tahoma"] input,html[data-font="tahoma"] select,html[data-font="tahoma"] textarea{font-family:Tahoma,"Segoe UI",sans-serif !important}
	html[data-font="mono"] body,html[data-font="mono"] button,html[data-font="mono"] input,html[data-font="mono"] select,html[data-font="mono"] textarea{font-family:ui-monospace,Menlo,Consolas,monospace !important}
</style>
<script>try{var __t=localStorage.getItem('alis_theme'),__f=localStorage.getItem('alis_font'),__z=localStorage.getItem('alis_fs');if(__t)document.documentElement.setAttribute('data-theme',__t);if(__f)document.documentElement.setAttribute('data-font',__f);if(__z)document.documentElement.style.fontSize=__z+'px';}catch(e){}</script>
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
const COMMON_WAVES_SCRIPT = "<canvas id=\"waves\" class=\"bg-canvas\" aria-hidden=\"true\"></canvas>\n<script>\n(function initSea(){\nconst canvas = document.getElementById('waves');\nif (!canvas) return;\nif (document.documentElement.classList.contains('gfx-off')) { canvas.style.display = 'none'; return; }\nconst x = canvas.getContext('2d'); let W, H, last = 0;\ncanvas.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;z-index:-1;pointer-events:none';\nfunction size(){ const d = Math.min(devicePixelRatio || 1, 1.5); W = innerWidth; H = innerHeight; canvas.width = W * d; canvas.height = H * d; x.setTransform(d, 0, 0, d, 0, 0); }\naddEventListener('resize', size); size();\n/* creatures are drawn once, then stamped every frame */\nfunction sprite(w, h, path, top, bottom, glow, extra){\nconst c = document.createElement('canvas'); c.width = w * 3; c.height = h * 3; const g = c.getContext('2d'); g.scale(3, 3); g.translate(w / 2, h / 2);\nconst f = g.createLinearGradient(0, -h / 3, 0, h / 3); f.addColorStop(0, top); f.addColorStop(1, bottom);\ng.shadowColor = glow; g.shadowBlur = 18; g.fillStyle = f; g.fill(new Path2D(path)); g.shadowBlur = 0; if (extra) extra(g);\nreturn { c, w, h };\n}\nconst dolphin = sprite(110, 70, 'M38 3Q28 0 23 -5Q12 -15 0 -12L-9 -25Q-10 -14 -14 -10Q-28 -5 -36 4L-50 0Q-41 9 -45 19L-33 9Q-19 4 -5 6L-10 18L7 7Q25 8 38 3Z', '#9fc3d1', '#1e3a5f', '#38bdf8', g => {\ng.fillStyle = 'rgba(226,232,240,.55)'; g.fill(new Path2D('M36 4Q18 2 2 3Q-16 1 -32 6Q-10 6 6 7Q24 8 36 4Z')); g.fillStyle = '#020617'; g.beginPath(); g.arc(24, -1, 1.5, 0, 7); g.fill(); });\nconst whale = sprite(200, 90, 'M80 6Q76 -24 30 -24Q-20 -22 -52 -2L-72 -20Q-86 -24 -92 -16Q-80 -10 -76 2Q-84 12 -96 14Q-82 24 -68 8Q-40 22 0 24Q58 28 80 6Z', '#475569', '#0b1a33', '#1e3a5f', g => {\ng.strokeStyle = 'rgba(203,213,225,.3)'; for (let i = 0; i < 6; i++) { g.beginPath(); g.moveTo(75 - i * 4, 9 + i * 2.4); g.quadraticCurveTo(40, 14 + i * 2.4, 5, 10 + i * 2.5); g.stroke(); } g.fillStyle = '#e2e8f0'; g.beginPath(); g.arc(56, -2, 2, 0, 7); g.fill(); });\nconst fish = sprite(30, 16, 'M11 0Q3 -7 -5 -1L-12 -6L-10 0L-12 6L-5 1Q3 7 11 0Z', '#cbd5e1', '#3b6478', '#5eead4');\nconst put = (s, px, py, ang, sc, dir, al) => { x.save(); x.globalAlpha = al === undefined ? 1 : al; x.translate(px, py); x.scale(dir * sc, sc); x.rotate(ang); x.drawImage(s.c, -s.w / 2, -s.h / 2, s.w, s.h); x.restore(); };\nconst rnd = i => { const v = Math.sin(i * 91.7) * 43758.5; return v - Math.floor(v); };\nconst dot = (px, py, r, col, al) => { x.globalAlpha = al; x.fillStyle = col; x.beginPath(); x.arc(px, py, r, 0, 7); x.fill(); x.globalAlpha = 1; };\nfunction jelly(px, py, r, s){\nconst p = 1 + Math.sin(s * 2) * .12; x.save(); x.translate(px, py); x.globalAlpha = .4;\nconst g = x.createRadialGradient(0, -r * .3, 1, 0, 0, r); g.addColorStop(0, '#f1e4d0'); g.addColorStop(1, 'rgba(148,163,184,.1)');\nx.fillStyle = g; x.beginPath(); x.ellipse(0, 0, r * p, r * .8 / p, 0, Math.PI, 0); x.quadraticCurveTo(0, r * .35, -r * p, 0); x.fill();\nx.strokeStyle = 'rgba(203,213,225,.55)'; for (let i = -3; i <= 3; i++) { x.beginPath(); x.moveTo(i * r * .24, 2); for (let k = 1; k <= 6; k++) x.lineTo(i * r * .24 + Math.sin(s * 2 + k + i) * 3, k * r * .34); x.stroke(); }\nx.restore();\n}\nfunction draw(t){\nif (!matchMedia('(prefers-reduced-motion: reduce)').matches) requestAnimationFrame(draw);\nif (document.hidden || getComputedStyle(canvas).display === 'none' || (t && t - last < 33)) return;\nlast = t; const s = (t || 0) / 1000, dark = document.documentElement.classList.contains('dark'), H0 = H * .34;\nconst sky = x.createLinearGradient(0, 0, 0, H);\n(dark ? ['#000209', '#071a3d', '#062254', '#01081c'] : ['#e8eef5', '#cfdbe6', '#b4c8d6', '#e2e8f0']).forEach((c, i) => sky.addColorStop([0, .33, .55, 1][i], c));\nx.fillStyle = sky; x.fillRect(0, 0, W, H);\nfor (let i = 0; i < 110; i++) dot(rnd(i) * W, rnd(i + 500) * H0, rnd(i + 9) * 1.1 + .2, i % 9 ? '#cbd5e1' : '#e9d8b4', .2 + .5 * Math.abs(Math.sin(s * .7 + i)));\nconst mx = W * .76, my = H * .13, halo = x.createRadialGradient(mx, my, 8, mx, my, 120); halo.addColorStop(0, 'rgba(233,216,180,.32)'); halo.addColorStop(1, 'transparent');\nx.fillStyle = halo; x.fillRect(mx - 120, my - 120, 240, 240); dot(mx, my, 22, '#e8dcc2', .92); dot(mx - 7, my - 5, 5, '#b9ae97', .45); dot(mx + 8, my + 7, 3.5, '#b9ae97', .45);\nconst bx = (s * 6) % (W + 80) - 40, by = H0 - 3 + Math.sin(s) * 2; x.fillStyle = '#0b1526'; x.beginPath(); x.moveTo(bx - 20, by); x.lineTo(bx + 20, by); x.lineTo(bx + 12, by + 8); x.lineTo(bx - 13, by + 8); x.fill();\nx.fillStyle = '#64748b'; x.beginPath(); x.moveTo(bx, by - 30); x.lineTo(bx + 15, by - 3); x.lineTo(bx, by - 3); x.moveTo(bx - 2, by - 24); x.lineTo(bx - 13, by - 3); x.lineTo(bx - 2, by - 3); x.fill(); dot(bx + 1, by - 31, 1.6, '#f5d08a', 1);\nfor (let k = 0; k < 7; k++) {\nconst y0 = H0 + Math.pow(k / 6, 1.35) * H * .42;\nconst wave = px => y0 + Math.sin(px / (48 + k * 13) + s * (.5 + k * .13) + k * 2) * (3 + k * 2.4) + Math.sin(px / (19 + k * 3) - s * 1.1 + k) * (1 + k * .7);\nif (k === 2) { const u = (s / 24) % 1; if (u < .6) { const px = u / .6 * (W + 240) - 120, py = y0 + 8 - Math.sin(u / .6 * Math.PI) * 30; put(whale, px, py, 0, .8, 1);\nif (u > .2 && u < .36) for (let i = 0; i < 26; i++) { const q = (s * 1.4 + rnd(i)) % 1; dot(px + 40 + (rnd(i + 3) - .5) * 46 * q, py - 22 - q * 60 + q * q * 34, 1.4, '#cbd5e1', 1 - q); } } }\nif (k === 3 || k === 5) { const u = (s / (k === 3 ? 7.5 : 6) + k * .21) % 1, p = u / .5, dir = k === 3 ? 1 : -1, rise = H * .17;\nif (p < 1) { const run = W * .65, px = dir > 0 ? W * .1 + p * run : W * .93 - p * run, py = y0 + 24 - Math.sin(p * Math.PI) * rise;\nconst ang = Math.atan2(-Math.cos(p * Math.PI) * rise * Math.PI, run), sc = k === 3 ? .7 : 1;\nput(dolphin, px, py, ang, sc, dir); if (k === 3) put(dolphin, px - 52, py + 26, ang, .5, dir, .85);\nfor (let i = 0; i < 16; i++) { const q = (s * 2 + rnd(i)) % 1; dot(px - dir * (18 + q * 40), py + 8 + (rnd(i + 7) - .5) * 22 + q * q * 30, 1.3, '#dbeafe', (1 - q) * .8); } } }\nx.beginPath(); x.moveTo(0, H); for (let px = 0; px <= W + 6; px += 6) x.lineTo(px, wave(px)); x.lineTo(W, H); x.closePath();\nconst g = x.createLinearGradient(0, y0 - 12, 0, y0 + H * .2);\ng.addColorStop(0, dark ? ['#1d5a9e', '#19529a', '#154892', '#113d84', '#0d3270', '#09265a', '#061a42'][k] : 'rgba(100,140,170,.4)');\ng.addColorStop(1, dark ? '#020a24' : 'rgba(226,232,240,.9)'); x.globalAlpha = .93; x.fillStyle = g; x.fill(); x.globalAlpha = 1;\nx.strokeStyle = k % 3 === 2 ? 'rgba(94,234,212,.22)' : 'rgba(186,210,230,' + (.12 + k * .025) + ')'; x.lineWidth = 1; x.stroke();\nfor (let i = 0; i < 12; i++) { const px = rnd(k * 31 + i) * W; if (Math.sin(s * 1.5 + i * 3 + k) > .4) dot(px, wave(px) + 2, 1.1, '#e2e8f0', .5); }\n}\nfor (let i = 0; i < 34; i++) { const q = i / 34, w = (6 + q * 46) * (.5 + .5 * Math.abs(Math.sin(s * 1.3 + i * 2))); x.globalAlpha = .3 * (1 - q); x.fillStyle = '#e9d8b4'; x.fillRect(mx - w / 2 + Math.sin(s + i) * 6, H0 + 8 + q * H * .4, w, 1.3); } x.globalAlpha = 1;\nfor (let i = 0; i < 18; i++) { const px = W + 60 - ((s * 22 + rnd(i) * 90) % (W + 200)); put(fish, px, H * .84 + (rnd(i + 2) - .5) * 70 + Math.sin(s * 2 + i) * 4, 0, .5 + rnd(i + 5) * .5, -1, .7); }\njelly(W * .14 + Math.sin(s * .3) * 14, H * .76 + Math.sin(s * .6) * 24, 19, s); jelly(W * .86, H * .9 + Math.sin(s * .5 + 2) * 20, 13, s + 2);\nfor (let i = 0; i < 40; i++) { const q = (s * (.025 + rnd(i) * .04) + rnd(i + 4)) % 1; dot(rnd(i + 8) * W + Math.sin(s + i) * 6, H - q * H * .45, .8 + rnd(i + 1) * 2, '#94c5d8', .35 * (1 - q)); }\n}\ndraw(0);\n})();\n</script>\n";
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
// پوسته‌ی اختصاصی Alis برای همه‌ی صفحه‌ها (ورود، نصب، پنل، وضعیت)
const ALIS_ST_LOOK = "<style>\nhtml body[data-st]{--a:#38bdf8;--b:#5eead4;--ink:#fff;--mut:#a1a1aa;--panel:rgba(8,12,24,.72);--line:rgba(255,255,255,.09);--page:#01040c;--r:20px;background:var(--page) fixed!important;font-family:var(--f),Vazirmatn,Tahoma,sans-serif!important;padding-top:76px}\nbody[data-st] button,body[data-st] h1,body[data-st] h2{font-family:inherit}\nbody[data-st] .st-meters,body[data-st] .st-box,body[data-st] .glass{background:var(--panel);border-color:var(--line);border-radius:var(--r)}\nbody[data-st] .st-name,body[data-st] .st-core b,body[data-st] .st-box h2{color:var(--ink)}\nbody[data-st] .st-core span,body[data-st] .st-legend,body[data-st] .st-brand,body[data-st] .st-hint,body[data-st] .st-steps{color:var(--mut)}\n.st-ring-v{background:conic-gradient(var(--a) calc(var(--v)*1%),var(--line) 0)!important}\n.st-ring-t{background:conic-gradient(var(--b) calc(var(--t)*1%),var(--line) 0)!important}\n.st-legend span:nth-child(1) i{background:var(--a)!important}.st-legend span:nth-child(2) i{background:var(--b)!important}\nbody[data-st] .st-chips span{color:var(--ink);border-color:var(--a)}\nbody[data-st] .st-actions>button:first-child{background:linear-gradient(120deg,var(--a),var(--b))!important}\nbody[data-st] .st-actions>button{border-radius:var(--r)!important}\nhtml body[data-st=aurora]{--a:#34d399;--b:#60a5fa;--page:#03131a;--r:30px}\nhtml body[data-st=aurora] .st-hero{display:flex;flex-direction:column}\nhtml body[data-st=aurora] .st-name{order:-1;font-size:40px;margin-bottom:10px}\nhtml body[data-st=matrix]{--a:#22c55e;--b:#a3e635;--ink:#dcfce7;--mut:#86a893;--panel:rgba(0,12,4,.85);--line:rgba(34,197,94,.3);--page:#000;--r:4px}\nhtml body[data-st=matrix] .st-ring{display:none}\nhtml body[data-st=matrix] .st-orb{width:100%;height:130px;border:1px solid var(--a);box-shadow:0 0 24px rgba(34,197,94,.25) inset}\nhtml body[data-st=matrix] .st-core{inset:0}\nhtml body[data-st=matrix] #status-card{border-radius:4px!important}\nhtml body[data-st=sunset]{--a:#fb923c;--b:#ec4899;--ink:#fff7ed;--mut:#fbcfe8;--panel:rgba(60,12,48,.62);--line:rgba(251,146,60,.28);--page:#22061f;--r:28px}\nhtml body[data-st=sunset] .st-meters{display:grid;grid-template-columns:1fr 1fr;border:0;background:none;gap:10px}\nhtml body[data-st=sunset] .st-meters>div{background:var(--panel)!important;border-radius:24px!important;border:1px solid var(--line)!important}\nhtml body[data-st=paper]{--a:#b45309;--b:#1d4ed8;--ink:#1c1917;--mut:#57534e;--panel:#fffdf7;--line:#d6cfbf;--page:#efe9da;--r:8px;font-size:18px}\nhtml body[data-st=paper] .st-meters>div+div{border-top:1px dashed var(--line)!important}\nhtml body[data-st=paper] .st-hero{border-bottom:2px dashed var(--line);padding-bottom:14px}\nhtml body[data-st=space]{--a:#f0abfc;--b:#818cf8;--page:#05010f;--panel:rgba(20,10,45,.7);--r:24px}\nhtml body[data-st=space] .st-meters{flex-direction:row;overflow-x:auto;scroll-snap-type:x mandatory;background:none;border:0;gap:10px}\nhtml body[data-st=space] .st-meters>div{min-width:78%;scroll-snap-align:center;background:var(--panel)!important;border:1px solid var(--line)!important;border-radius:24px!important}\nhtml body[data-st=space] .st-orb{width:250px;height:250px}\n#st-bg{position:fixed;inset:0;width:100%;height:100%;z-index:-1;pointer-events:none}\nbody:not([data-bg=waves]) #waves{display:none}\n#st-pick{position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:100;width:min(92vw,420px);display:flex;flex-direction:column;align-items:center;pointer-events:none}\n#st-pick>*{pointer-events:auto}\n#st-tab{padding:10px 20px;border-radius:999px;color:#fff;font-weight:700;font-size:13px;background:linear-gradient(120deg,var(--a),var(--b));box-shadow:0 10px 25px -8px var(--a);animation:stbob 2.2s ease-in-out infinite}\n@keyframes stbob{50%{transform:translateY(8px)}}\n@media (prefers-reduced-motion:reduce){#st-tab{animation:none}}\n#st-panel{margin-top:14px;width:100%;max-height:70vh;overflow:auto;padding:14px;border-radius:20px;background:var(--panel);backdrop-filter:blur(18px);border:1px solid var(--line);color:var(--ink)}\n#st-panel[hidden]{display:none}\n#st-panel h3{font-size:12px;margin:8px 0 6px;color:var(--mut)}\n#st-panel div{display:flex;flex-wrap:wrap;gap:6px}\n#st-panel button{padding:7px 12px;border-radius:12px;border:1px solid var(--line);font-size:12px}\n#st-panel button[aria-pressed=true]{border-color:var(--a);box-shadow:0 0 0 2px var(--a)}\n@property --v{syntax:'<number>';inherits:true;initial-value:0}\n@property --t{syntax:'<number>';inherits:true;initial-value:0}\n.st-orb{transition:--v 1s,--t 1s,width .6s,height .6s,border-radius .6s}\n.st-ring,.st-core{transition:inset .6s,border-radius .6s}\n.st-core small{font-size:13px;font-weight:700;color:var(--a)}\n.st-orb.pop{animation:stpop .7s cubic-bezier(.3,1.6,.5,1)}\n@keyframes stpop{from{transform:scale(.55);opacity:0}}\nhtml body[data-st=aurora] .st-orb{width:260px;height:260px;border-radius:44% 56% 52% 48%;overflow:hidden;border:2px solid var(--a)}\nhtml body[data-st=aurora] .st-ring{-webkit-mask:none;mask:none;border-radius:0;inset:auto}\nhtml body[data-st=aurora] .st-ring-v{left:0;right:0;bottom:0;height:calc(var(--v)*1%);background:linear-gradient(var(--a),var(--b))!important;opacity:.45;transition:height 1s}\nhtml body[data-st=aurora] .st-ring-t{left:0;bottom:0;height:8px;width:calc(var(--t)*1%);background:var(--b)!important}\nhtml body[data-st=aurora] .st-core{inset:0}\nhtml body[data-st=matrix] .st-orb{width:100%;height:170px}\nhtml body[data-st=matrix] .st-ring{display:block;-webkit-mask:repeating-linear-gradient(90deg,#000 0 9px,transparent 9px 13px);mask:repeating-linear-gradient(90deg,#000 0 9px,transparent 9px 13px);border-radius:0;inset:auto 12px;height:14px}\nhtml body[data-st=matrix] .st-ring-v{bottom:34px;background:linear-gradient(90deg,var(--a) calc(var(--v)*1%),var(--line) 0)!important}\nhtml body[data-st=matrix] .st-ring-t{bottom:12px;background:linear-gradient(90deg,var(--b) calc(var(--t)*1%),var(--line) 0)!important}\nhtml body[data-st=matrix] .st-core{inset:0 0 55px}\nhtml body[data-st=sunset] .st-orb{width:290px;height:150px;overflow:hidden}\nhtml body[data-st=sunset] .st-ring{bottom:auto;height:290px;left:0;right:0}\nhtml body[data-st=sunset] .st-ring-t{left:22px;right:22px;top:22px;height:246px}\nhtml body[data-st=sunset] .st-ring-v{background:conic-gradient(from 270deg,var(--a) calc(var(--v)*.5%),var(--line) 0 50%,transparent 0)!important}\nhtml body[data-st=sunset] .st-ring-t{background:conic-gradient(from 270deg,var(--b) calc(var(--t)*.5%),var(--line) 0 50%,transparent 0)!important}\nhtml body[data-st=sunset] .st-core{inset:50px 40px 0}\nhtml body[data-st=paper] .st-orb{width:100%;height:190px}\nhtml body[data-st=paper] .st-ring{-webkit-mask:none;mask:none;border-radius:0;inset:auto 16px;height:10px;border:1px solid var(--ink)}\nhtml body[data-st=paper] .st-ring-v{bottom:30px;background:linear-gradient(270deg,var(--a) calc(var(--v)*1%),transparent 0)!important}\nhtml body[data-st=paper] .st-ring-t{bottom:10px;background:linear-gradient(270deg,var(--b) calc(var(--t)*1%),transparent 0)!important}\nhtml body[data-st=paper] .st-core{inset:0 0 50px}\nhtml body[data-st=paper] .st-core b{font-size:64px}\nhtml body[data-st=space] .st-orb{width:300px;height:240px}\nhtml body[data-st=space] .st-ring{-webkit-mask:none;mask:none;inset:0 auto 0 auto;width:46px;border-radius:999px;border:1px solid var(--line)}\nhtml body[data-st=space] .st-ring-v{left:0;background:linear-gradient(0deg,var(--a) calc(var(--v)*1%),var(--line) 0)!important}\nhtml body[data-st=space] .st-ring-t{right:0;background:linear-gradient(0deg,var(--b) calc(var(--t)*1%),var(--line) 0)!important}\nhtml body[data-st=space] .st-core{inset:0 56px}\n#st-panel label{font-size:12px}#st-panel input[type=color]{width:34px;height:28px;background:none;border:0;vertical-align:middle}\nhtml body[data-st] .glass{min-width:0;max-width:min(100%,36rem);overflow:hidden}\n#st-tab{padding:6px 12px!important;font-size:11px!important}\nhtml body[data-st]{padding-top:60px}\n.st-actions>button{transition:transform .15s}.st-actions>button:active{transform:scale(.96)}\n/* orbit: glowing glass tiles */\nhtml body[data-st=orbit] .st-meters{display:grid;grid-template-columns:1fr 1fr;gap:10px;background:none;border:0}\nhtml body[data-st=orbit] .st-meters>div{background:var(--panel)!important;border:1px solid var(--line)!important;border-top:2px solid var(--a)!important;border-radius:18px;box-shadow:0 -8px 22px -14px var(--a)!important}\n/* aurora: gradient pills */\nhtml body[data-st=aurora] .st-meters{background:none;border:0;gap:10px}\nhtml body[data-st=aurora] .st-meters>div{border:2px solid transparent!important;border-radius:999px;padding:12px 28px!important;background:linear-gradient(#06202a,#06202a) padding-box,linear-gradient(90deg,var(--a),var(--b)) border-box!important}\nhtml body[data-st=aurora] .st-actions{display:flex;flex-direction:column}\nhtml body[data-st=aurora] .st-actions>button{flex-direction:row;justify-content:space-between!important;border-radius:999px!important;padding:13px 22px!important}\nhtml body[data-st=aurora] .st-actions>button>span:first-child{flex-direction:row}\nhtml body[data-st=aurora] .st-box{border-radius:40px 8px}\nhtml body[data-st=aurora] #qr-modal{align-items:flex-end}\nhtml body[data-st=aurora] #qr-modal-card{border-radius:44px 44px 0 0!important;border:2px solid var(--a)!important;animation:qr-up .5s}\nhtml body[data-st=aurora] #qrcode-container{padding:14px;background:#fff;border-radius:28px}\n/* matrix: terminal */\nhtml body[data-st=matrix] .st-meters,html body[data-st=matrix] .st-box{border:1px dashed var(--a);border-radius:0}\nhtml body[data-st=matrix] .st-meters>div>div:first-child>span:first-child::before,html body[data-st=matrix] .st-box h2::before{content:'> ';color:var(--a)}\nhtml body[data-st=matrix] .st-meters [id$=progress]{border-radius:0;box-shadow:0 0 8px var(--a)}\nhtml body[data-st=matrix] .st-actions{grid-template-columns:1fr;gap:4px}\nhtml body[data-st=matrix] .st-actions>button{flex-direction:row;justify-content:space-between!important;border-radius:0!important;border:0!important;border-right:4px solid var(--a)!important;background:rgba(34,197,94,.08)!important;padding:12px!important}\nhtml body[data-st=matrix] .st-actions>button>span:first-child{flex-direction:row}\nhtml body[data-st=matrix] .st-chips span{border-radius:0}\nhtml body[data-st=matrix] #qr-modal-card{border-radius:0!important;border:1px solid var(--a)!important;background:#000!important;box-shadow:0 0 40px var(--a);animation:qr-type .6s steps(9)}\nhtml body[data-st=matrix] #qr-modal-card h3::before{content:'root@alis:~$ ';color:var(--a);font-family:monospace}\n/* sunset: soft blobs and round bubbles */\nhtml body[data-st=sunset] .st-meters>div{border-radius:36px 36px 36px 8px!important;text-align:center}\nhtml body[data-st=sunset] .st-meters>div:nth-child(even){border-radius:36px 36px 8px 36px!important}\nhtml body[data-st=sunset] .st-actions{display:flex;overflow-x:auto;padding:6px 2px 12px;scroll-snap-type:x mandatory}\nhtml body[data-st=sunset] .st-actions>button{flex:0 0 112px;height:112px;border-radius:50%!important;scroll-snap-align:start;font-size:10px}\nhtml body[data-st=sunset] .st-actions>button:first-child{background:linear-gradient(160deg,var(--a),var(--b))!important}\nhtml body[data-st=sunset] #qr-modal-card{rotate:-3deg;border-radius:10px!important;background:#fff7ed!important;padding-bottom:42px;animation:qr-drop .6s cubic-bezier(.3,1.5,.5,1)}\nhtml body[data-st=sunset] #qr-modal-card h3{color:#831843!important}\n/* paper: ticket */\nhtml body[data-st=paper] .st-meters{box-shadow:4px 4px 0 var(--line)}\nhtml body[data-st=paper] .st-meters>div{display:block}\nhtml body[data-st=paper] .st-actions{display:block;border-top:2px solid var(--ink)}\nhtml body[data-st=paper] .st-actions>button{width:100%;flex-direction:row;justify-content:space-between!important;border-radius:0!important;border:0!important;border-bottom:1px dashed var(--ink)!important;background:none!important;color:var(--ink)!important;padding:14px 4px!important}\nhtml body[data-st=paper] .st-actions>button>span:first-child{flex-direction:row}\nhtml body[data-st=paper] .st-actions>button:first-child *{color:var(--a)!important}\nhtml body[data-st=paper] .st-box{box-shadow:4px 4px 0 var(--line)}\nhtml body[data-st=paper] #qr-modal-card{border-radius:4px!important;border:3px double #1c1917!important;background:radial-gradient(circle at 0 50%,#555 12px,transparent 13px),radial-gradient(circle at 100% 50%,#555 12px,transparent 13px),#fffdf7!important;animation:qr-up .4s}\n/* space: swipe cards, three columns, spinning portal */\nhtml body[data-st=space] .st-actions{grid-template-columns:repeat(6,1fr)}\nhtml body[data-st=space] .st-actions>button{grid-column:span 3;clip-path:polygon(14% 0,86% 0,100% 50%,86% 100%,14% 100%,0 50%);border-radius:0!important;background:rgba(129,140,248,.18)!important;font-size:11px;padding:16px 18px!important}\nhtml body[data-st=space] .st-actions>button:first-child{grid-column:1/-1;background:linear-gradient(90deg,var(--a),var(--b))!important}\nhtml body[data-st=space] .st-box{border-style:dashed;border-color:var(--b)}\nhtml body[data-st=space] #qr-modal-card{border-radius:50% 50% 24px 24px/22% 22% 24px 24px!important;padding-top:44px;border:2px solid var(--a)!important;box-shadow:0 0 60px var(--b);animation:qr-spin .7s}\n#qrcode-container{background:#fff;padding:8px}\n@keyframes qr-up{from{translate:0 100%}}\n@keyframes qr-type{from{clip-path:inset(0 0 100% 0)}to{clip-path:inset(0)}}\n@keyframes qr-drop{from{translate:0 -60vh;rotate:20deg}}\n@keyframes qr-spin{from{rotate:-200deg;scale:.1}}\n#st-pick{transition:translate .3s,opacity .3s}\n#st-pick.away{translate:0 -70px;opacity:0}\nhtml body[data-st] #st-dl>button{background:var(--panel)!important;border:1px solid var(--line)!important;border-radius:var(--r)!important;color:var(--ink)!important;padding:14px!important}\nhtml body[data-st] #st-dl>button *{color:var(--ink)!important}\nhtml body[data-st] #software-downloads-content>div{background:var(--panel)!important;border:1px solid var(--line)!important;border-radius:var(--r)!important}\nhtml body[data-st] #software-downloads-content a{border-radius:calc(var(--r)*.7)!important;border-color:var(--a)!important;background:transparent!important;color:var(--ink)!important}\nhtml body[data-st=aurora] #software-downloads-content a{border-radius:999px!important}\nhtml body[data-st=matrix] #software-downloads-content a{border-style:dashed!important}\nhtml body[data-st=matrix] #software-downloads-content a::before{content:'$ get ';font-family:monospace;color:var(--a)}\nhtml body[data-st=sunset] #software-downloads-content>div{border-radius:34px 34px 34px 8px!important}\nhtml body[data-st=paper] #software-downloads-content a{border:0!important;border-bottom:1px dashed var(--ink)!important;border-radius:0!important}\nhtml body[data-st=space] #software-downloads-content>div{clip-path:polygon(18px 0,100% 0,100% calc(100% - 18px),calc(100% - 18px) 100%,0 100%,0 18px);border-radius:0!important}\n</style>\n<script>\nwindow.AlisLook=(function(){\nvar T={\"orbit\": {\"name\": \"اقیانوس\", \"icon\": \"🌊\", \"font\": \"Vazirmatn\", \"bg\": \"waves\"}, \"aurora\": {\"name\": \"شفق\", \"icon\": \"🌌\", \"font\": \"Lalezar\", \"bg\": \"aurora\"}, \"matrix\": {\"name\": \"ماتریکس\", \"icon\": \"💻\", \"font\": \"Noto Kufi Arabic\", \"bg\": \"matrix\"}, \"sunset\": {\"name\": \"غروب\", \"icon\": \"🌇\", \"font\": \"Marhey\", \"bg\": \"bubbles\"}, \"paper\": {\"name\": \"کاغذی\", \"icon\": \"📜\", \"font\": \"Markazi Text\", \"bg\": \"dots\"}, \"space\": {\"name\": \"کهکشان\", \"icon\": \"✨\", \"font\": \"Reem Kufi\", \"bg\": \"stars\"}};\nvar F=['Vazirmatn','Lalezar','Marhey','Markazi Text','Reem Kufi','Noto Kufi Arabic'];\nvar B={waves:'دریا',stars:'ستاره',matrix:'باران کد',bubbles:'حباب',aurora:'شفق',dots:'ذرات',none:'ساده'};\nvar l=document.createElement('link');l.rel='stylesheet';\nl.href='https://fonts.googleapis.com/css2?'+F.map(function(f){return 'family='+f.replace(/ /g,'+');}).join('&')+'&display=swap';\ndocument.head.appendChild(l);\nvar cv,x,P=[],mode,raf,last=0,W,H;\nfunction size(){if(!cv)return;W=cv.width=innerWidth;H=cv.height=innerHeight;P=[];var n=mode==='matrix'?Math.ceil(W/16):mode==='aurora'?4:60;\n for(var i=0;i<n;i++)P.push({x:mode==='matrix'?i*16:Math.random()*W,y:Math.random()*H,r:Math.random(),v:.3+Math.random()});}\nfunction draw(ts){\n if(!matchMedia('(prefers-reduced-motion: reduce)').matches)raf=requestAnimationFrame(draw);\n if(ts&&ts-last<40)return;last=ts||0;\n var css=getComputedStyle(document.body),a=css.getPropertyValue('--a').trim(),b=css.getPropertyValue('--b').trim();\n x.globalAlpha=1;\n if(mode==='matrix'){x.fillStyle='rgba(0,0,0,.12)';x.fillRect(0,0,W,H);x.font='14px monospace';x.fillStyle=a;\n  P.forEach(function(p){x.fillText(Math.random()<.5?'0':'1',p.x,p.y);p.y+=14*p.v;if(p.y>H)p.y=-Math.random()*200;});return;}\n x.clearRect(0,0,W,H);\n P.forEach(function(p,i){\n  x.fillStyle=x.strokeStyle=i%2?a:b;\n  if(mode==='aurora'){var cx=W/2+Math.sin((ts||0)/4000+i*2)*W*.45,cy=H*(.15+i*.25),g=x.createRadialGradient(cx,cy,0,cx,cy,W*.8);\n   g.addColorStop(0,i%2?a:b);g.addColorStop(1,'transparent');x.globalAlpha=.22;x.fillStyle=g;x.fillRect(0,0,W,H);return;}\n  x.beginPath();\n  if(mode==='stars'){x.globalAlpha=.3+.7*Math.abs(Math.sin((ts||0)/900*p.v+i));x.arc(p.x,p.y,p.r*1.6+.3,0,7);x.fill();p.y=(p.y+p.v*.2)%H;}\n  else if(mode==='bubbles'){x.globalAlpha=.35;x.arc(p.x,p.y,5+p.r*24,0,7);x.stroke();p.y-=p.v;if(p.y<-30)p.y=H+30;}\n  else{x.globalAlpha=.5;x.arc(p.x,p.y,2+p.r*2,0,7);x.fill();p.x=(p.x+p.v*.5)%W;p.y=(p.y+Math.sin((ts||0)/1500+i)*.4+H)%H;}\n });\n}\n\naddEventListener('resize',size);\nvar C=[['a','رنگ اصلی'],['b','رنگ دوم'],['page','زمینه'],['ink','متن']];\nfunction colors(c){C.forEach(function(k){var v=c&&c[k[0]];if(v)document.body.style.setProperty('--'+k[0],v);else document.body.style.removeProperty('--'+k[0]);});}\nfunction bg(m){if(!cv){cv=document.createElement('canvas');cv.id='st-bg';document.body.prepend(cv);x=cv.getContext('2d');}\n cancelAnimationFrame(raf);mode=m;size();x.clearRect(0,0,W,H);if(m!=='waves'&&m!=='none')draw(0);}\nfunction controls(box,k,set){\n function row(title,items,cur,key){var h=document.createElement('h3');h.textContent=title;var r=document.createElement('div');\n  items.forEach(function(it){var e=document.createElement('button');e.type='button';e.textContent=it[1];e.setAttribute('aria-pressed',it[0]===cur);\n   if(key==='f')e.style.fontFamily=\"'\"+it[0]+\"'\";e.onclick=function(){set(key,it[0]);};r.appendChild(e);});box.appendChild(h);box.appendChild(r);}\n row('تم',Object.keys(T).map(function(i){return [i,T[i].name];}),k.t,'t');\n row('فونت',F.map(function(f){return [f,f];}),k.f,'f');\n row('پس‌زمینه',Object.keys(B).map(function(i){return [i,B[i]];}),k.b,'b');\n var h=document.createElement('h3');h.textContent='رنگ دلخواه';var r=document.createElement('div');\n C.forEach(function(n){var l=document.createElement('label');l.textContent=n[1]+' ';var e=document.createElement('input');e.type='color';\n  var cur=(k.c&&k.c[n[0]])||getComputedStyle(document.body).getPropertyValue('--'+n[0]).trim();\n  if(cur.length===4)cur='#'+cur[1]+cur[1]+cur[2]+cur[2]+cur[3]+cur[3];\n  e.value=/^#[0-9a-f]{6}$/i.test(cur)?cur:'#000000';e.onchange=function(){var c=Object.assign({},k.c);c[n[0]]=e.value;set('c',c);};l.appendChild(e);r.appendChild(l);});\n box.appendChild(h);box.appendChild(r);\n}\nreturn {T:T,controls:controls,colors:colors,bg:bg};\n})();\n</script>\n<div id=\"st-pick\"><button id=\"st-tab\" type=\"button\" aria-expanded=\"false\">🎨 ظاهر صفحه</button><div id=\"st-panel\" hidden></div></div>\n<script>\n(function(){\nvar A=window.AlisLook,T=A.T,def=(window.statusUser&&window.statusUser.status_look)||{},save={};\ntry{save=JSON.parse(localStorage.getItem('st_look')||'{}');}catch(e){}\nif((def.force||0)>(save.ts||0))save={};\nfunction look(){var t=T[save.t]?save.t:(T[def.t]?def.t:'orbit'),own=save.t&&save.t!==def.t;\n return {t:t,f:save.f||(!own&&def.f)||T[t].font,b:save.b||(!own&&def.b)||T[t].bg,c:save.c||(own?null:def.c)};}\nwindow.__stNoWaves=look().b!=='waves';\nfunction store(){save.ts=Date.now();try{localStorage.setItem('st_look',JSON.stringify(save));}catch(e){}}\nfunction change(key,val){if(key==='t')save={t:val};else save[key]=val;store();\n if(look().b==='waves'&&window.__stNoWaves){location.reload();return;}apply(key==='t');}\nfunction apply(pop){\n var k=look(),d=document.body;d.dataset.st=k.t;d.dataset.bg=k.b;d.style.setProperty('--f',\"'\"+k.f+\"'\");\n document.documentElement.classList.toggle('dark',k.t!=='paper');A.colors(k.c);A.bg(k.b);\n var o=document.getElementById('st-orb');if(pop&&o){o.classList.remove('pop');void o.offsetWidth;o.classList.add('pop');}\n var box=document.getElementById('st-panel');box.textContent='';A.controls(box,k,change);\n var z=document.createElement('button');z.type='button';z.textContent='برگشت به پیش‌فرض';z.style.marginTop='10px';\n z.onclick=function(){save={};store();if(look().b==='waves'&&window.__stNoWaves){location.reload();return;}apply(true);};box.appendChild(z);\n}\ndocument.getElementById('st-tab').onclick=function(){var p=document.getElementById('st-panel');p.hidden=!p.hidden;this.setAttribute('aria-expanded',!p.hidden);};\napply(true);\n})();\n</script>\n<script>\n(function(){function upd(){var pk=document.getElementById('st-pick');if(!pk)return;\nvar y=Math.max(window.scrollY,document.body.scrollTop,document.documentElement.scrollTop);\npk.classList.toggle('away',y>40&&document.getElementById('st-panel').hidden);}\ndocument.addEventListener('scroll',upd,{passive:true,capture:true});upd();})();\n</script>\n";
const ALIS_ST_ADMIN = "<style>\n#st-bg{position:fixed;inset:0;width:100%;height:100%;z-index:-1;pointer-events:none}\nhtml body[data-ap]{--line:rgba(148,163,184,.25);background:var(--page) fixed!important;color:var(--ink);font-family:var(--f),Vazirmatn,sans-serif!important}\nhtml body[data-ap] button,html body[data-ap] input,html body[data-ap] select{font-family:inherit}\nhtml body[data-ap]:not([data-bg=waves]) #waves{display:none}\nhtml body[data-ap] header{border-color:var(--a)!important}\nhtml body[data-ap] .bg-blue-600{background:linear-gradient(120deg,var(--a),var(--b))!important}\nhtml body[data-ap] .text-blue-500,html body[data-ap] .text-blue-400{color:var(--a)!important}\nhtml body[data-ap=matrix] .rounded-md{border-radius:3px}\nhtml body[data-ap=sunset] .rounded-md,html body[data-ap=aurora] .rounded-md{border-radius:20px}\n#ap-box button{padding:7px 11px;border-radius:12px;border:1px solid #334155;font-size:12px;margin:0 0 6px 6px}\n#ap-box button[aria-pressed=true]{border-color:#22d3ee;box-shadow:0 0 0 2px #22d3ee}\n#ap-box h3{font-size:12px;color:#94a3b8;margin:8px 0 6px}#ap-box label{font-size:12px;margin-left:8px}\nhtml body[data-ap] main>div.grid:first-of-type>div{background:rgba(5,11,24,.78)!important;border-color:var(--line)!important;backdrop-filter:blur(6px)}\nhtml body[data-ap] #users-list>*,html body[data-ap] #inbounds-grid>*{background:rgba(5,11,24,.84)!important}\n/* ocean */\nhtml body[data-ap=orbit] main>div.grid:first-of-type>div{border-radius:20px;border-top:2px solid var(--a)!important}\nhtml body[data-ap=orbit] main>div.grid:first-of-type>div:last-child{grid-column:span 2}\nhtml body[data-ap=orbit] #users-list>*,html body[data-ap=orbit] #inbounds-grid>*{border-radius:22px!important;border-right:3px solid var(--a)!important}\n/* aurora */\nhtml body[data-ap=aurora] main>div.grid:first-of-type{grid-template-columns:1fr}\nhtml body[data-ap=aurora] main>div.grid:first-of-type>div{border-radius:999px!important;padding:14px 30px!important;border:1px solid var(--a)!important}\nhtml body[data-ap=aurora] header .flex-wrap>button{border-radius:999px!important}\nhtml body[data-ap=aurora] #users-list>*,html body[data-ap=aurora] #inbounds-grid>*{border-radius:40px 10px!important;border:2px solid transparent!important;background:linear-gradient(#06202a,#06202a) padding-box,linear-gradient(135deg,var(--a),var(--b)) border-box!important}\n/* matrix */\nhtml body[data-ap=matrix] main>div.grid:first-of-type{grid-template-columns:1fr;gap:4px}\nhtml body[data-ap=matrix] main>div.grid:first-of-type>div,html body[data-ap=matrix] #users-list>*,html body[data-ap=matrix] #inbounds-grid>*{border-radius:0!important;border:1px dashed var(--a)!important;border-right:6px solid var(--a)!important;background:rgba(0,14,5,.88)!important}\nhtml body[data-ap=matrix] header .flex-wrap>button{border-radius:0!important;border-style:dashed!important}\n/* sunset */\nhtml body[data-ap=sunset] main>div.grid:first-of-type>div{border-radius:34px 34px 34px 8px!important;text-align:center;background:rgba(60,12,48,.75)!important}\nhtml body[data-ap=sunset] main>div.grid:first-of-type>div:first-child{grid-column:span 2}\nhtml body[data-ap=sunset] header .flex-wrap>button{border-radius:50%!important;padding:13px!important}\nhtml body[data-ap=sunset] #users-list>*,html body[data-ap=sunset] #inbounds-grid>*{border-radius:34px!important;background:rgba(60,12,48,.82)!important}\n/* paper */\nhtml body[data-ap=paper] main>div.grid:first-of-type{display:block;background:#fffdf7;border:2px solid #1c1917;box-shadow:6px 6px 0 #d6cfbf}\nhtml body[data-ap=paper] main>div.grid:first-of-type>div{background:none!important;border:0!important;border-bottom:1px dashed #57534e!important;border-radius:0!important;box-shadow:none}\nhtml body[data-ap=paper] #users-list>*,html body[data-ap=paper] #inbounds-grid>*{background:#fffdf7!important;border:1px solid #1c1917!important;border-radius:4px!important;box-shadow:5px 5px 0 #d6cfbf}\n/* space */\nhtml body[data-ap=space] main>div.grid:first-of-type{display:flex;overflow-x:auto;scroll-snap-type:x mandatory;padding-bottom:8px}\nhtml body[data-ap=space] main>div.grid:first-of-type>div{flex:0 0 72%;scroll-snap-align:center;min-height:130px;border-radius:28px!important;border:1px solid var(--b)!important;background:rgba(20,10,45,.82)!important}\nhtml body[data-ap=space] #users-list>*,html body[data-ap=space] #inbounds-grid>*{border-radius:0!important;clip-path:polygon(22px 0,100% 0,100% calc(100% - 22px),calc(100% - 22px) 100%,0 100%,0 22px);border:1px solid var(--a)!important;background:rgba(20,10,45,.88)!important}\n/* one look for every window in the panel */\nhtml body[data-ap]{--ui:linear-gradient(170deg,rgba(9,19,38,.97),rgba(2,6,15,.98));--edge:rgba(125,170,200,.22)}\nhtml body[data-ap] :is(#user-modal-card,#qr-modal-card,#custom-confirm-card,.ax-bx,#user-edit-modal>div,#settings-modal>div,#theme-modal>div,#pwa-install-modal>div,#usage-warning-modal>div,#ip-selector-modal>div){background:var(--ui)!important;color:#e2e8f0;border:1px solid var(--edge)!important;border-top:2px solid var(--a)!important;border-radius:28px!important;box-shadow:0 24px 70px -20px #000,0 -10px 40px -28px var(--a)!important}\nhtml body[data-ap] :is(#user-modal,#settings-modal,#user-edit-modal,#theme-modal,#pwa-install-modal,#usage-warning-modal,#ip-selector-modal,#custom-confirm-modal,.ax-ov){background:rgba(0,3,10,.72)!important;backdrop-filter:blur(8px)}\nhtml body[data-ap] :is([id$=modal],.ax-ov) :is(input:not([type=checkbox]):not([type=radio]):not([type=color]):not([type=file]):not([type=range]),select,textarea){background:#030a17!important;color:#e2e8f0!important;border:1px solid var(--edge)!important;border-radius:14px!important;min-height:42px}\nhtml body[data-ap] :is([id$=modal],.ax-ov) :is(input,select,textarea):focus{outline:0;border-color:var(--a)!important;box-shadow:0 0 0 3px color-mix(in srgb,var(--a) 25%,transparent)!important}\nhtml body[data-ap] :is([id$=modal],.ax-ov) input[type=checkbox]{accent-color:var(--b)}\nhtml body[data-ap] :is([id$=modal],.ax-ov) :is(h2,h3){color:#f1f5f9;font-weight:900}\nhtml body[data-ap] :is([id$=modal],.ax-ov) label{color:#b6c6d8}\nhtml body[data-ap] :is([id$=modal],.ax-ov) form :is(.rounded-md,.rounded-lg,.rounded-xl):not(button):not(input):not(select):not(textarea){background:rgba(148,190,220,.05)!important;border-color:var(--edge)!important;border-radius:20px!important}\nhtml body[data-ap] #settings-modal>div>div>*{margin-bottom:10px}\nhtml body[data-ap] :is([id$=modal],.ax-ov) button[type=submit],html body[data-ap] #custom-confirm-ok{background:linear-gradient(100deg,#0e5a86,#0f766e)!important;color:#fff!important;border:0!important;border-radius:16px!important}\nhtml body[data-ap] #custom-confirm-card{text-align:center}\nhtml body[data-ap] #custom-confirm-card::before{content:'⚓';display:block;width:58px;height:58px;line-height:58px;margin:0 auto 10px;border-radius:50%;font-size:26px;border:1px solid var(--a);background:#061426}\nhtml body[data-ap] #custom-confirm-card button{border-radius:16px!important}\n/* the app window */\nhtml body[data-ap] #pwa-install-modal>div::before{content:'A';display:flex;align-items:center;justify-content:center;width:92px;height:92px;margin:0 auto 16px;border-radius:30px;font:900 46px sans-serif;color:#fff;background:linear-gradient(145deg,#0ea5e9,#0f766e 60%,#082f49);box-shadow:0 0 0 8px rgba(56,189,248,.08),0 0 45px -6px var(--a);animation:ap-float 3s ease-in-out infinite}\nhtml body[data-ap] #pwa-install-modal>div::after{content:'پنل علیرضا  🐬';display:block;text-align:center;margin-top:14px;font-weight:900;font-size:20px;color:#e8dcc2;letter-spacing:0}\n@keyframes ap-float{50%{translate:0 -7px}}\n/* quick-create button and sheet */\nhtml body .ax-fab:active{scale:.92}\nhtml body .ax-fab{width:46px!important;height:46px!important;min-width:0!important;padding:0!important;font-size:25px!important;line-height:1!important;border-radius:16px!important;background:linear-gradient(145deg,#0e5a86,#0f766e)!important;box-shadow:0 8px 22px -8px #38bdf8!important;transition:scale .15s}\nhtml body[data-ap] .ax-bx :is(.ax-card,.ax-opt):not(.on){background:rgba(148,190,220,.06)!important;border:1px solid var(--edge)!important;border-radius:18px!important}\nhtml body .ax-fab{bottom:calc(8px + env(safe-area-inset-bottom,0px))!important;scale:.72;opacity:.92;transition:bottom .35s,scale .35s,opacity .35s!important}\nhtml body .ax-fab.end{bottom:calc(44px + env(safe-area-inset-bottom,0px))!important;scale:1;opacity:1}\nhtml body .ax-fab.end:active{scale:.92}\nhtml body .ax-fab{left:0!important;right:0!important;margin-inline:auto!important;transform:none!important;transform-origin:50% 100%}\n</style>\n<script>\nwindow.AlisLook=(function(){\nvar T={\"orbit\": {\"name\": \"اقیانوس\", \"icon\": \"🌊\", \"font\": \"Vazirmatn\", \"bg\": \"waves\"}, \"aurora\": {\"name\": \"شفق\", \"icon\": \"🌌\", \"font\": \"Lalezar\", \"bg\": \"aurora\"}, \"matrix\": {\"name\": \"ماتریکس\", \"icon\": \"💻\", \"font\": \"Noto Kufi Arabic\", \"bg\": \"matrix\"}, \"sunset\": {\"name\": \"غروب\", \"icon\": \"🌇\", \"font\": \"Marhey\", \"bg\": \"bubbles\"}, \"paper\": {\"name\": \"کاغذی\", \"icon\": \"📜\", \"font\": \"Markazi Text\", \"bg\": \"dots\"}, \"space\": {\"name\": \"کهکشان\", \"icon\": \"✨\", \"font\": \"Reem Kufi\", \"bg\": \"stars\"}};\nvar F=['Vazirmatn','Lalezar','Marhey','Markazi Text','Reem Kufi','Noto Kufi Arabic'];\nvar B={waves:'دریا',stars:'ستاره',matrix:'باران کد',bubbles:'حباب',aurora:'شفق',dots:'ذرات',none:'ساده'};\nvar l=document.createElement('link');l.rel='stylesheet';\nl.href='https://fonts.googleapis.com/css2?'+F.map(function(f){return 'family='+f.replace(/ /g,'+');}).join('&')+'&display=swap';\ndocument.head.appendChild(l);\nvar cv,x,P=[],mode,raf,last=0,W,H;\nfunction size(){if(!cv)return;W=cv.width=innerWidth;H=cv.height=innerHeight;P=[];var n=mode==='matrix'?Math.ceil(W/16):mode==='aurora'?4:60;\n for(var i=0;i<n;i++)P.push({x:mode==='matrix'?i*16:Math.random()*W,y:Math.random()*H,r:Math.random(),v:.3+Math.random()});}\nfunction draw(ts){\n if(!matchMedia('(prefers-reduced-motion: reduce)').matches)raf=requestAnimationFrame(draw);\n if(ts&&ts-last<40)return;last=ts||0;\n var css=getComputedStyle(document.body),a=css.getPropertyValue('--a').trim(),b=css.getPropertyValue('--b').trim();\n x.globalAlpha=1;\n if(mode==='matrix'){x.fillStyle='rgba(0,0,0,.12)';x.fillRect(0,0,W,H);x.font='14px monospace';x.fillStyle=a;\n  P.forEach(function(p){x.fillText(Math.random()<.5?'0':'1',p.x,p.y);p.y+=14*p.v;if(p.y>H)p.y=-Math.random()*200;});return;}\n x.clearRect(0,0,W,H);\n P.forEach(function(p,i){\n  x.fillStyle=x.strokeStyle=i%2?a:b;\n  if(mode==='aurora'){var cx=W/2+Math.sin((ts||0)/4000+i*2)*W*.45,cy=H*(.15+i*.25),g=x.createRadialGradient(cx,cy,0,cx,cy,W*.8);\n   g.addColorStop(0,i%2?a:b);g.addColorStop(1,'transparent');x.globalAlpha=.22;x.fillStyle=g;x.fillRect(0,0,W,H);return;}\n  x.beginPath();\n  if(mode==='stars'){x.globalAlpha=.3+.7*Math.abs(Math.sin((ts||0)/900*p.v+i));x.arc(p.x,p.y,p.r*1.6+.3,0,7);x.fill();p.y=(p.y+p.v*.2)%H;}\n  else if(mode==='bubbles'){x.globalAlpha=.35;x.arc(p.x,p.y,5+p.r*24,0,7);x.stroke();p.y-=p.v;if(p.y<-30)p.y=H+30;}\n  else{x.globalAlpha=.5;x.arc(p.x,p.y,2+p.r*2,0,7);x.fill();p.x=(p.x+p.v*.5)%W;p.y=(p.y+Math.sin((ts||0)/1500+i)*.4+H)%H;}\n });\n}\n\naddEventListener('resize',size);\nvar C=[['a','رنگ اصلی'],['b','رنگ دوم'],['page','زمینه'],['ink','متن']];\nfunction colors(c){C.forEach(function(k){var v=c&&c[k[0]];if(v)document.body.style.setProperty('--'+k[0],v);else document.body.style.removeProperty('--'+k[0]);});}\nfunction bg(m){if(!cv){cv=document.createElement('canvas');cv.id='st-bg';document.body.prepend(cv);x=cv.getContext('2d');}\n cancelAnimationFrame(raf);mode=m;size();x.clearRect(0,0,W,H);if(m!=='waves'&&m!=='none')draw(0);}\nfunction controls(box,k,set){\n function row(title,items,cur,key){var h=document.createElement('h3');h.textContent=title;var r=document.createElement('div');\n  items.forEach(function(it){var e=document.createElement('button');e.type='button';e.textContent=it[1];e.setAttribute('aria-pressed',it[0]===cur);\n   if(key==='f')e.style.fontFamily=\"'\"+it[0]+\"'\";e.onclick=function(){set(key,it[0]);};r.appendChild(e);});box.appendChild(h);box.appendChild(r);}\n row('تم',Object.keys(T).map(function(i){return [i,T[i].name];}),k.t,'t');\n row('فونت',F.map(function(f){return [f,f];}),k.f,'f');\n row('پس‌زمینه',Object.keys(B).map(function(i){return [i,B[i]];}),k.b,'b');\n var h=document.createElement('h3');h.textContent='رنگ دلخواه';var r=document.createElement('div');\n C.forEach(function(n){var l=document.createElement('label');l.textContent=n[1]+' ';var e=document.createElement('input');e.type='color';\n  var cur=(k.c&&k.c[n[0]])||getComputedStyle(document.body).getPropertyValue('--'+n[0]).trim();\n  if(cur.length===4)cur='#'+cur[1]+cur[1]+cur[2]+cur[2]+cur[3]+cur[3];\n  e.value=/^#[0-9a-f]{6}$/i.test(cur)?cur:'#000000';e.onchange=function(){var c=Object.assign({},k.c);c[n[0]]=e.value;set('c',c);};l.appendChild(e);r.appendChild(l);});\n box.appendChild(h);box.appendChild(r);\n}\nreturn {T:T,controls:controls,colors:colors,bg:bg};\n})();\n</script>\n<script>\n(function(){\nvar A=window.AlisLook,T=A.T,cfg={status_look:{},panel_look:{}};\nvar PAL={orbit:['#38bdf8','#5eead4','#01040c','#e2e8f0'],aurora:['#34d399','#60a5fa','#03131a','#ffffff'],matrix:['#22c55e','#a3e635','#000000','#dcfce7'],\n sunset:['#fb923c','#ec4899','#22061f','#fff7ed'],paper:['#b45309','#1d4ed8','#efe9da','#1c1917'],space:['#f0abfc','#818cf8','#05010f','#ffffff']};\nfunction full(l){var t=T[l.t]?l.t:'orbit',P=PAL[t];return {t:t,f:l.f||T[t].font,b:l.b||T[t].bg,c:Object.assign({a:P[0],b:P[1],page:P[2],ink:P[3]},l.c)};}\nfunction paint(){var l=cfg.panel_look;var k=full(l),d=document.body;d.dataset.ap=k.t;d.dataset.bg=k.b;d.style.setProperty('--f',\"'\"+k.f+\"'\");\n document.documentElement.classList.toggle('dark',k.t!=='paper');A.colors(k.c);A.bg(k.b);}\nasync function load(){try{var j=await(await fetch('/api/settings/bulk')).json();['status_look','panel_look'].forEach(function(n){try{cfg[n]=JSON.parse(j[n]||'{}');}catch(e){}});}catch(e){}}\nload().then(paint);\nwindow.stThemeModal=async function(){\n await load();var tab='status_look';\n var m=document.createElement('div');m.dir='rtl';m.style.cssText='position:fixed;inset:0;z-index:200;background:rgba(0,0,0,.7);display:flex;align-items:center;justify-content:center;padding:14px';\n var c=document.createElement('div');c.id='ap-box';c.style.cssText='width:100%;max-width:400px;max-height:85vh;overflow:auto;background:#0b1020;color:#fff;border:1px solid #243b6b;border-radius:20px;padding:16px';\n m.appendChild(c);m.onclick=function(e){if(e.target===m)m.remove();};document.body.appendChild(m);\n function btn(text,fn,on){var b=document.createElement('button');b.type='button';b.textContent=text;if(on!==undefined)b.setAttribute('aria-pressed',on);b.onclick=fn;c.appendChild(b);return b;}\n var force=false;\n function render(msg){\n  c.textContent='';\n  btn('صفحه وضعیت کاربرها',function(){tab='status_look';render();},tab==='status_look');\n  btn('پنل ادمین',function(){tab='panel_look';render();},tab==='panel_look');\n  A.controls(c,full(cfg[tab]),function(key,val){if(key==='t')cfg[tab]={t:val};else{cfg[tab].t=cfg[tab].t||'orbit';cfg[tab][key]=val;}if(tab==='panel_look')paint();render();});\n  c.appendChild(document.createElement('h3'));\n  if(tab==='status_look')btn('انتخاب شخصی کاربرها هم پاک شه',function(){force=!force;this.setAttribute('aria-pressed',force);},force);\n  btn('ذخیره',async function(){var v=Object.assign({},cfg[tab]);v.t=v.t||'orbit';if(tab==='status_look'&&force)v.force=Date.now();\n   var s={};s[tab]=JSON.stringify(v);\n   try{var r=await fetch('/api/settings/bulk',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({settings:s})});if(!r.ok)throw 0;cfg[tab]=v;if(tab==='panel_look')paint();render('ذخیره شد');}\n   catch(e){render('ذخیره نشد، دوباره امتحان کن');}});\n  btn('بستن',function(){m.remove();});\n  var p=document.createElement('p');p.textContent=msg||'';c.appendChild(p);\n }\n render();\n};\n})();\n</script>\n<script>\n(function(){function upd(){var f=document.querySelector('.ax-fab');if(!f)return;var d=document.documentElement,\ny=Math.max(window.scrollY,d.scrollTop,document.body.scrollTop),h=Math.max(d.scrollHeight,document.body.scrollHeight);\nvar rest=h-y-window.innerHeight;if(rest<50)f.classList.add('end');else if(rest>180)f.classList.remove('end');}\ndocument.addEventListener('scroll',upd,{passive:true,capture:true});addEventListener('resize',upd);\nnew ResizeObserver(upd).observe(document.body);upd();setTimeout(upd,800);})();\n</script>\n";
const ALIS_SKIN = `<style>
html.dark body{background:radial-gradient(120% 60% at 50% 0,#08182f 0,transparent 70%),#01040c fixed !important}
html:not(.dark) body{background:linear-gradient(180deg,#dbeafe,#f8fafc 40%) fixed !important}
body{font-family:Vazirmatn,Tahoma,system-ui,sans-serif}
body > div.max-w-md{border-radius:26px !important;box-shadow:0 30px 70px -25px #0008,inset 0 1px 0 #ffffff14 !important}
header{border-bottom-color:#60a5fa44 !important;backdrop-filter:blur(12px)}
input:not([type=checkbox]):not([type=radio]):not([type=range]),select,textarea{border-radius:14px !important}
input:focus,select:focus,textarea:focus{outline:0;box-shadow:0 0 0 3px #3b82f655 !important}
button{transition:transform .12s,filter .12s}
button:active{transform:scale(.96)}
[class*="rounded-md"]{border-radius:14px}
/* مودال‌ها وسط صفحه، نه از پایین */
body .ax-ov{align-items:center !important;justify-content:center !important;padding:16px !important;backdrop-filter:blur(6px)}
body .ax-bx{max-width:420px !important;width:100% !important;max-height:min(78vh,620px) !important;overflow:auto !important;border-radius:22px !important;background:linear-gradient(180deg,#14213d,#0b1226) !important;border-color:#60a5fa55 !important;animation:al-pop .18s ease-out;box-shadow:0 30px 80px -20px #000a}
body .ax-opt{border-radius:16px !important;padding:14px 16px !important;background:#ffffff0a !important;border-color:#ffffff14 !important;transition:transform .1s}
body .ax-opt:active{transform:scale(.98)}
body .ax-opt.on{background:linear-gradient(135deg,#1d4ed8,#0ea5e9) !important;border-color:#93c5fd !important}
@keyframes al-pop{from{transform:scale(.92);opacity:0}}
/* نشان شناور کوچیک برای تغییر عکس/اسم - جدا از هدر اصلی، مزاحم نیست */
.al-toast-wrap{position:fixed;left:50%;bottom:calc(96px + env(safe-area-inset-bottom,0px));transform:translateX(-50%);z-index:99999;display:flex;flex-direction:column;gap:8px;pointer-events:none;align-items:center}
.al-toast{pointer-events:auto;background:#0f1b35ee;color:#e8f1ff;border:1px solid #60a5fa55;padding:10px 18px;border-radius:999px;font-size:13px;font-weight:600;box-shadow:0 12px 30px -8px #000a;animation:al-toast-in .18s ease-out,al-toast-out .25s ease-in 1.9s forwards;white-space:nowrap;max-width:88vw;overflow:hidden;text-overflow:ellipsis}
@keyframes al-toast-in{from{transform:translateY(10px);opacity:0}}
@keyframes al-toast-out{to{transform:translateY(6px);opacity:0}}
/* گوشی: کل پنجره (با دکمه‌هاش) یک‌جا اسکرول می‌شه؛ پایینش جای خالی داره تا پشت نوار برگه‌های مرورگر نمونه */
@media (max-width:767px){
#user-modal,#user-edit-modal,#settings-modal{align-items:flex-start !important;overflow-y:auto;overscroll-behavior:contain;-webkit-backdrop-filter:none !important;backdrop-filter:none !important;padding-bottom:calc(110px + env(safe-area-inset-bottom,0px)) !important}
#user-modal>div,#user-edit-modal>div,#settings-modal>div{max-height:none !important;flex-shrink:0;margin-top:auto;margin-bottom:auto}
#user-modal form,#user-modal form>div,#user-edit-modal form,#user-edit-modal form>div,#settings-modal>div>div{flex:none !important;min-height:auto !important;max-height:none !important;overflow:visible !important}
#user-modal form>div>div:last-child{flex:none !important;max-height:none !important;overflow:visible !important}
}
@media (prefers-reduced-motion:reduce){*{animation:none !important;transition:none !important}}
html.dark body>div.max-w-md:has(#password){background:rgba(11,15,22,.88)!important;border:1px solid rgba(148,163,184,.2)!important;border-top:2px solid #5f8f94!important;backdrop-filter:blur(16px);box-shadow:0 30px 70px -25px #000!important;animation:lg-in .6s}
html body>div.max-w-md:has(#password) h1,html body>div.max-w-md:has(#password) h2{font-size:23px;color:#e8dcc2!important;text-shadow:none}
html.dark body>div.max-w-md:has(#password) input{background:#070a10!important;border:1px solid #2b3544!important;padding:13px!important}
html body>div.max-w-md:has(#password) input:focus{border-color:#5f8f94!important;box-shadow:0 0 0 3px #5f8f9433!important}
html body>div.max-w-md:has(#password) button[type=submit]{background:#27494f!important;color:#eef4f4!important;border:0!important;border-radius:14px!important;padding:13px!important}
html body>div.max-w-md:has(#password) :is(a,button:not([type=submit])){color:#9fb4c2!important}
html body:has(>div.max-w-md #password){background:#05070b!important}
html body:has(>div.max-w-md #password) #waves{filter:blur(5px) saturate(.4) brightness(.7)}
@property --g{syntax:'<angle>';inherits:false;initial-value:0deg}
@keyframes lg-spin{to{--g:360deg}}
@keyframes lg-in{from{translate:0 30px;opacity:0}}
</style>
<script>
window.alisToast = function (msg) {
  var wrap = document.querySelector('.al-toast-wrap');
  if (!wrap) { wrap = document.createElement('div'); wrap.className = 'al-toast-wrap'; document.body.appendChild(wrap); }
  var el = document.createElement('div'); el.className = 'al-toast'; el.textContent = msg;
  wrap.appendChild(el); setTimeout(function () { el.remove(); }, 2200);
};
</script>
`;
const HTML_TEMPLATES = {
	nginx: "<!doctype html>\n<html lang=\"fa\" dir=\"rtl\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1,viewport-fit=cover,user-scalable=no\">\n<title>فضانورد منظومه شمسی</title>\n<link href=\"https://fonts.googleapis.com/css2?family=Vazirmatn:wght@400;800&display=swap\" rel=\"stylesheet\">\n<style>\n*{box-sizing:border-box;margin:0;padding:0;user-select:none;-webkit-user-select:none;-webkit-touch-callout:none}\nhtml,body{height:100%;overflow:hidden;background:#070b1f;color:#eef;font-family:Vazirmatn,Tahoma,sans-serif}\ncanvas{display:block;width:100%;height:100%;touch-action:none}\n#hud{position:fixed;top:0;inset-inline:0;padding:calc(env(safe-area-inset-top) + 10px) 14px;pointer-events:none;font-size:14px;line-height:1.8;text-shadow:0 1px 3px #000}\n#msg{font-weight:800}\n.pad{position:fixed;bottom:calc(env(safe-area-inset-bottom) + 16px);display:flex;gap:10px;direction:ltr}\n#l{left:14px}#r{right:14px}\nbutton{font:800 18px Vazirmatn,Tahoma,sans-serif;color:#fff;background:#ffffff22;border:2px solid #ffffff66;border-radius:50%;width:64px;height:64px;touch-action:none}\nbutton.on{background:#ffb703aa}\n#act{position:fixed;left:50%;transform:translateX(-50%);bottom:calc(env(safe-area-inset-bottom) + 96px);width:auto;height:48px;border-radius:24px;padding:0 22px;background:#ffb703;color:#201400;border:0;display:none;white-space:nowrap}\n</style>\n</head>\n<body>\n<canvas id=\"c\"></canvas>\n<div id=\"hud\"><div id=\"msg\"></div><div id=\"info\"></div></div>\n<div class=\"pad\" id=\"l\"><button data-k=\"left\">◀</button><button data-k=\"right\">▶</button></div>\n<div class=\"pad\" id=\"r\"><button data-k=\"down\">▼</button><button data-k=\"up\">▲</button></div>\n<button id=\"act\"></button>\n<script>\nconst cv=document.getElementById('c'),g=cv.getContext('2d');\nlet W,H;function size(){const d=devicePixelRatio||1;W=innerWidth;H=innerHeight;cv.width=W*d;cv.height=H*d;g.setTransform(d,0,0,d,0,0)}\naddEventListener('resize',size);size();\n// name, color, orbit, radius, gravity, sky, ground, feature, sample, fact\nconst P=[\n['عطارد','#b5aaa0',130,11,.38,'#05060d','#7d746c','crater','کانی آهن','روزش ۴۳۰ و شبش ۱۸۰- درجه است'],\n['زهره','#e8b56a',185,17,.9,'#a85a18','#5a2e14','volcano','سنگ آتشفشانی','داغ‌ترین سیاره؛ از گدازه دوری کن'],\n['زمین','#3d8bfd',250,18,1,'#6ec3ff','#3f8f3a','tree','برگ','تنها سیاره‌ای که حیات شناخته‌شده دارد'],\n['مریخ','#d9532c',315,14,.38,'#d9916a','#9c3d1f','rover','خاک سرخ','بلندترین آتشفشان منظومه اینجاست'],\n['مشتری','#d8a878',420,36,2.2,'#8a5a3c','#d9b48a','storm','گاز هلیوم','سطح جامد ندارد؛ روی سکوی ابری هستی'],\n['زحل','#e9d18b',530,31,1.07,'#6b6a8a','#cdb878','rings','یخ حلقه','حلقه‌هایش از یخ و سنگ‌اند (سکوی ابری)'],\n['اورانوس','#8fe3e0',630,24,.9,'#1f7f8c','#a7e8ea','crystal','الماس','تقریباً به پهلو می‌چرخد (سکوی ابری)'],\n['نپتون','#4361ee',725,23,1.14,'#101a5c','#4a63c9','geyser','بلور متان','بادهای بسیار تند دارد (سکوی ابری)']\n].map((a,i)=>({n:a[0],c:a[1],o:a[2],r:a[3],g:a[4],sky:a[5],gr:a[6],f:a[7],s:a[8],fact:a[9],a:i*2.3,done:false,x:0,y:0}));\ntry{const s=JSON.parse(localStorage.getItem('astro')||'[]');P.forEach((p,i)=>p.done=!!s[i])}catch(e){}\nconst stars=Array.from({length:220},()=>[Math.random(),Math.random(),Math.random()*1.8+.3]);\nconst K={},$=id=>document.getElementById(id),act=$('act');\nconst keys={ArrowLeft:'left',ArrowRight:'right',ArrowUp:'up',ArrowDown:'down',KeyA:'left',KeyD:'right',KeyW:'up',KeyS:'down',Space:'up'};\naddEventListener('keydown',e=>{if(keys[e.code]){K[keys[e.code]]=1;e.preventDefault()}if(e.code==='Enter'||e.code==='KeyE'){e.preventDefault();doAct()}});\naddEventListener('keyup',e=>{if(keys[e.code])K[keys[e.code]]=0});\ndocument.querySelectorAll('[data-k]').forEach(b=>{const set=v=>{K[b.dataset.k]=v;b.classList.toggle('on',!!v)};\nb.onpointerdown=e=>{b.setPointerCapture(e.pointerId);set(1)};b.onpointerup=b.onpointercancel=b.onlostpointercapture=()=>set(0)});\naddEventListener('blur',()=>{for(const k in K)K[k]=0});\nlet mode='space',ship={x:0,y:200,vx:0,vy:0,a:-1.57},near=null,cur,L,S,t=0,note='',noteT=0,action=null;\nconst say=s=>{note=s;noteT=4};\nfunction doAct(){if(action)action()}\nact.onclick=()=>{doAct();act.blur()};\nfunction land(p){cur=p;mode='land';L={x:W*.2,y:80,vx:30,vy:0,fuel:100,pad:W*.65};say('با ▲ ترمز کن و آرام روی سکو بنشین')}\nfunction surface(){mode='walk';const w=2400;\nS={x:200,y:0,vy:0,dir:1,o2:100,got:0,plat:[],items:[],haz:[],deco:[]};\nfor(let i=0;i<30;i++)S.deco.push({x:Math.random()*w,s:.5+Math.random()});\nfor(let i=0;i<5;i++){const x=500+i*380;S.plat.push({x:x-60,y:60+(i%3)*30,w:120});S.items.push({x,y:i%2?20:100+(i%3)*30})}\nif(cur.f!=='tree')for(let i=0;i<4;i++)S.haz.push({x:650+i*430,w:70});\nsay(cur.fact)}\nfunction takeoff(){ship.x=cur.x+cur.r+40;ship.y=cur.y;ship.vx=ship.vy=0;mode='space';say(P.every(p=>p.done)?'🏆 تبریک! کل منظومه را کاوش کردی':'برو سراغ سیاره بعدی')}\nfunction update(dt){t+=dt;noteT-=dt;action=null;let label='';\nP.forEach(p=>{const a=p.a+t*6/p.o;p.x=Math.cos(a)*p.o;p.y=Math.sin(a)*p.o});\nif(mode==='space'){\n ship.a+=((K.right|0)-(K.left|0))*3.2*dt;\n const th=(K.up?170:0)-(K.down?100:0);ship.vx+=Math.cos(ship.a)*th*dt;ship.vy+=Math.sin(ship.a)*th*dt;\n const f=Math.pow(.5,dt);ship.vx*=f;ship.vy*=f;ship.x+=ship.vx*dt;ship.y+=ship.vy*dt;\n const d=Math.hypot(ship.x,ship.y);\n if(d<75){ship.vx+=ship.x/d*600*dt;ship.vy+=ship.y/d*600*dt;say('🔥 زیادی به خورشید نزدیک شدی!')}\n if(d>850){ship.vx-=ship.x/d*300*dt;ship.vy-=ship.y/d*300*dt}\n near=P.find(p=>Math.hypot(p.x-ship.x,p.y-ship.y)<p.r+35)||null;\n if(near){label='فرود روی '+near.n;action=()=>land(near)}\n}else if(mode==='land'){\n const th=K.up&&L.fuel>0;L.vy+=(25+cur.g*22)*dt;if(th){L.vy-=130*dt;L.fuel-=14*dt}\n L.vx+=((K.right|0)-(K.left|0))*70*dt;L.x=Math.max(20,Math.min(W-20,L.x+L.vx*dt));L.y+=L.vy*dt;if(L.y<30){L.y=30;L.vy=0}\n if(L.y>=H-190){if(L.vy<70&&Math.abs(L.x-L.pad)<60)surface();else{const why=L.vy>=70?'خیلی تند فرود آمدی':'روی سکو ننشستی';land(cur);say('💥 '+why+'؛ دوباره!')}}\n}else{\n const dir=(K.right|0)-(K.left|0);if(dir)S.dir=dir;\n let wind=cur.f==='geyser'?Math.sin(t)*70:0;\n S.x=Math.max(40,Math.min(2360,S.x+(dir*190+wind)*dt));\n const old=S.y;S.vy-=(250+cur.g*450)*dt;S.y+=S.vy*dt;let ground=S.y<=0;if(ground)S.y=0;\n for(const p of S.plat)if(S.vy<=0&&old>=p.y&&S.y<=p.y&&S.x>p.x&&S.x<p.x+p.w){S.y=p.y;ground=true}\n if(ground){S.vy=0;if(K.up)S.vy=430}\n S.items=S.items.filter(i=>{if(Math.abs(i.x-S.x)<28&&Math.abs(i.y-S.y-25)<40){S.got++;say('نمونه برداشتی: '+cur.s);return false}return true});\n S.o2-=1.3*dt;\n if(S.y<3&&S.haz.some(h=>S.x>h.x&&S.x<h.x+h.w))S.o2-=22*dt;\n if(S.o2<=0){surface();say('اکسیژن تمام شد! از اول')}\n if(Math.abs(S.x-120)<70){S.o2=Math.min(100,S.o2+40*dt);label='بازگشت به فضا';action=()=>{if(S.got===5){cur.done=true;try{localStorage.setItem('astro',JSON.stringify(P.map(p=>p.done)))}catch(e){}}takeoff()}}\n}\nact.style.display=label?'block':'none';if(act.textContent!==label)act.textContent=label}\nconst circ=(x,y,r,c)=>{g.fillStyle=c;g.beginPath();g.arc(x,y,r,0,7);g.fill()};\nconst rect=(x,y,w,h,c)=>{g.fillStyle=c;g.fillRect(x,y,w,h)};\nconst tri=(x,y,w,h,c)=>{g.fillStyle=c;g.beginPath();g.moveTo(x-w,y);g.lineTo(x,y-h);g.lineTo(x+w,y);g.fill()};\nconst starfield=()=>stars.forEach(s=>rect(s[0]*W,s[1]*H,s[2],s[2],'#cfd8ff'));\nfunction rocket(x,y,a,flame){g.save();g.translate(x,y);g.rotate(a);\n if(flame){g.rotate(Math.PI/2);tri(0,14,6,-14-Math.random()*10,'#ff9f1c');g.rotate(-Math.PI/2)}\n g.fillStyle='#f1f4ff';g.beginPath();g.moveTo(20,0);g.quadraticCurveTo(6,-12,-14,-8);g.lineTo(-14,8);g.quadraticCurveTo(6,12,20,0);g.fill();\n rect(-16,-13,9,6,'#e63946');rect(-16,7,9,6,'#e63946');circ(3,0,4,'#48cae4');g.restore()}\nfunction astro(x,y,d,walk){const s=walk?Math.sin(t*14)*5:0;\n rect(x-d*16-5,y-36,10,20,'#9aa3b5');rect(x-9,y-13,7,13+s/2,'#dfe4f0');rect(x+2,y-13,7,13-s/2,'#dfe4f0');\n rect(x-12,y-36,24,25,'#fff');circ(x,y-45,13,'#fff');circ(x+d*4,y-45,8,'#1d3557');circ(x+d*6,y-48,2,'#9bf6ff')}\nfunction draw(){\n if(mode==='space'){rect(0,0,W,H,'#070b1f');starfield();\n  const z=Math.min(1,Math.max(.55,W/800));g.save();g.translate(W/2,H/2);g.scale(z,z);g.translate(-ship.x,-ship.y);\n  g.strokeStyle='#ffffff1c';P.forEach(p=>{g.beginPath();g.arc(0,0,p.o,0,7);g.stroke()});\n  circ(0,0,62+Math.sin(t*2)*4,'#ffb70344');circ(0,0,48,'#ffca3a');\n  g.textAlign='center';g.font='14px Vazirmatn,Tahoma';\n  P.forEach(p=>{circ(p.x,p.y,p.r,p.c);\n   if(p.f==='rings'){g.strokeStyle='#e9d18baa';g.lineWidth=5;g.beginPath();g.ellipse(p.x,p.y,p.r*1.8,p.r*.5,-.4,0,7);g.stroke();g.lineWidth=1}\n   g.fillStyle='#fff';g.fillText(p.n+(p.done?' ✓':''),p.x,p.y-p.r-8)});\n  rocket(ship.x,ship.y,ship.a,K.up);g.restore();\n  const m=P.find(p=>!p.done);if(m){const a=Math.atan2(m.y-ship.y,m.x-ship.x);if(Math.hypot(m.x-ship.x,m.y-ship.y)>150){g.save();g.translate(W/2+Math.cos(a)*70,H/2+Math.sin(a)*70);g.rotate(a);rect(-6,-2,12,4,m.c);circ(8,0,5,m.c);g.restore()}}\n }else if(mode==='land'){rect(0,0,W,H,cur.sky);starfield();const y=H-175;\n  rect(0,y,W,175,cur.gr);rect(L.pad-60,y-5,120,8,'#ffb703');rocket(L.x,L.y,-Math.PI/2,K.up&&L.fuel>0)\n }else{const base=H-180,cam=Math.max(0,Math.min(2400-W,S.x-W/2));\n  rect(0,0,W,H,cur.sky);if(cur.f!=='tree'&&cur.f!=='volcano')starfield();\n  circ(W*.8,120,cur===P[0]?40:18,'#ffe08a');\n  if(cur.f==='rings'){g.strokeStyle='#e9d18b88';g.lineWidth=18;g.beginPath();g.ellipse(W/2,base,W*.8,base*.7,-.3,3.14,6.28);g.stroke();g.lineWidth=1}\n  g.save();g.translate(-cam,0);\n  for(const d of S.deco){const x=d.x,s=d.s;\n   if(cur.f==='volcano'){tri(x,base,70*s,120*s,'#3b1b0d');circ(x,base-118*s,8*s,'#ff6b1a')}\n   else if(cur.f==='tree'){rect(x-4,base-40*s,8,40*s,'#6b4226');circ(x,base-48*s,24*s,'#2d6a4f');circ(x+90,70+s*50,22*s,'#ffffffaa')}\n   else if(cur.f==='crystal'){tri(x,base,12*s,70*s,'#d8fbffcc');rect((x+t*20)%2400,(t*120*s+x)%base,3,9,'#fff')}\n   else if(cur.f==='geyser'){tri(x,base,30*s,25*s,'#27408b');for(let i=0;i<4;i++)circ(x+Math.sin(t)*i*15,base-30-((t*60+i*25)%100),5,'#cfe0ff88')}\n   else if(cur.f==='storm'){circ(x,120+s*120,45*s,'#e8c39e55');if(Math.sin(t*2+x)>.995)rect(x,0,3,base,'#fff9')}\n   else if(cur.f==='rings')circ(x,80+s*90+Math.sin(t+x)*8,5*s,'#dff6ff');\n   else{circ(x,base-3,13*s,'#0003');tri(x+50,base,18*s,22*s,cur.gr)}}\n  if(cur.f==='rover'){const x=900+Math.sin(t*.4)*120;rect(x-30,base-30,60,16,'#ddd');rect(x+12,base-52,4,22,'#aaa');rect(x+8,base-60,16,10,'#333');for(let i=-1;i<2;i++)circ(x+i*24,base-9,9,'#222')}\n  rect(0,base,2400,180,cur.gr);\n  S.haz.forEach(h=>rect(h.x,base-3,h.w,10,cur.f==='volcano'||cur.f==='rover'?'#ff5400':'#9d4edd'));\n  S.plat.forEach(p=>rect(p.x,base-p.y,p.w,10,'#e9ecf5cc'));\n  S.items.forEach(i=>{const y=base-i.y-18+Math.sin(t*3+i.x)*4;circ(i.x,y,14,'#ffd16655');circ(i.x,y,7,'#ffd166')});\n  rect(80,base-6,80,6,'#888');rocket(120,base-30,-Math.PI/2);\n  astro(S.x,base-S.y,S.dir,(K.left||K.right)&&!S.vy);g.restore()}\n}\nfunction hud(){\n $('msg').textContent=noteT>0?note:'';\n $('info').textContent=mode==='space'?`سیارات کاوش‌شده: ${P.filter(p=>p.done).length} از ۸ (▲ گاز، ◀▶ چرخش)`\n :mode==='land'?`${cur.n} | سرعت ${Math.round(L.vy)} ${L.vy<70?'🟢':'🔴'} | سوخت ${Math.max(0,Math.round(L.fuel))}٪`\n :`${cur.n} | اکسیژن ${Math.round(S.o2)}٪ | ${cur.s}: ${S.got}/5 | جاذبه ${cur.g}g`}\nsay('به سمت یک سیاره پرواز کن و فرود بیا');\nlet last=performance.now();\n(function loop(now){const dt=Math.min(.033,Math.max(0,(now-last)/1000));last=now;update(dt);draw();hud();requestAnimationFrame(loop)})(last);\n</script>\n</body>\n</html>\n",
	lost: "<!doctype html>\n<html lang=\"fa\" dir=\"rtl\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1,user-scalable=no\">\n<title>گمشده در فضا</title>\n<style>\nhtml,body{margin:0;height:100%;overflow:hidden;background:#12082b;font-family:Tahoma,sans-serif}\ncanvas{display:block;touch-action:none;user-select:none}\n</style>\n</head>\n<body>\n<canvas id=\"c\"></canvas>\n<script>\nconst c=document.getElementById('c'),g=c.getContext('2d');\nlet W,H,x,y,tx,ty,rocks,stars,score,t,over,best=0;\ntry{best=+localStorage.getItem('lost')||0}catch(e){}\nfunction size(){W=c.width=innerWidth;H=c.height=innerHeight}\naddEventListener('resize',size);size();\nfunction reset(){x=tx=W/2;y=ty=H*.75;rocks=[];stars=[];score=0;t=0;over=false}\nconst back=Array.from({length:120},()=>[Math.random(),Math.random(),Math.random()*2+.5]);\nfunction move(e){tx=e.clientX;ty=e.clientY-(e.pointerType==='touch'?60:0)}\nc.onpointermove=move;\nc.onpointerdown=e=>{if(over)reset();move(e)};\nconst K={};\nonkeydown=e=>{K[e.key]=1;if(over&&e.key==='Enter')reset()};\nonkeyup=e=>K[e.key]=0;\nconst circ=(x,y,r,col)=>{g.fillStyle=col;g.beginPath();g.arc(x,y,r,0,7);g.fill()};\nconst text=(s,y,size)=>{g.fillStyle='#fff';g.font='bold '+size+'px Tahoma';g.textAlign='center';g.direction='rtl';g.fillText(s,W/2,y)};\nlet last=0;\nfunction loop(now){\n const dt=Math.min(.033,(now-last)/1000||0);last=now;\n if(!over){\n  t+=dt;\n  tx+=((K.ArrowRight|0)-(K.ArrowLeft|0))*400*dt;ty+=((K.ArrowDown|0)-(K.ArrowUp|0))*400*dt;\n  tx=Math.max(15,Math.min(W-15,tx));ty=Math.max(50,Math.min(H-20,ty));\n  const f=Math.min(1,dt*8);x+=(tx-x)*f;y+=(ty-y)*f;\n  if(Math.random()<dt*(1.2+t/15))rocks.push({x:Math.random()*W,y:-40,r:12+Math.random()*22,v:130+Math.random()*120+t*4});\n  if(Math.random()<dt*.9)stars.push({x:Math.random()*W,y:-20,v:150});\n  for(const o of [...rocks,...stars])o.y+=o.v*dt;\n  stars=stars.filter(s=>{if(Math.hypot(s.x-x,s.y-y)<30){score++;return false}return s.y<H+20});\n  rocks=rocks.filter(r=>r.y<H+40);\n  if(rocks.some(r=>Math.hypot(r.x-x,r.y-y)<r.r+13)){over=true;best=Math.max(best,score);try{localStorage.setItem('lost',best)}catch(e){}}\n }\n g.fillStyle='#12082b';g.fillRect(0,0,W,H);\n back.forEach(s=>{g.fillStyle='#b8a9ff';g.fillRect(s[0]*W,(s[1]*H+t*30*s[2])%H,s[2],s[2])});\n stars.forEach(s=>{circ(s.x,s.y,12,'#ffd16655');circ(s.x,s.y,6,'#ffd166')});\n rocks.forEach(r=>{circ(r.x,r.y,r.r,'#8d7b9f');circ(r.x-r.r*.3,r.y-r.r*.2,r.r*.25,'#665577')});\n g.strokeStyle='#ffffff66';g.beginPath();g.moveTo(x,y+10);g.quadraticCurveTo(x+Math.sin(t*3)*30,y+40,x,y+70);g.stroke();\n g.fillStyle='#fff';g.fillRect(x-10,y,20,20);g.fillRect(x-10,y+18,7,10);g.fillRect(x+3,y+18,7,10);\n circ(x,y-8,13,'#fff');circ(x,y-8,8,'#1d3557');circ(x+3,y-11,2,'#9bf6ff');\n text('ستاره: '+score+'   رکورد: '+best,32,16);\n if(over){text('به سیارک خوردی!',H/2-20,28);text('برای شروع دوباره لمس کن',H/2+20,16)}\n else if(t<5)text('انگشتت رو بکش، ستاره جمع کن',H/2,18);\n requestAnimationFrame(loop)\n}\nreset();requestAnimationFrame(loop);\n</script>\n</body>\n</html>\n",
	monster: "<!doctype html>\n<html lang=\"fa\" dir=\"rtl\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1,user-scalable=no\">\n<title>فرار از دیو</title>\n<style>\nhtml,body{margin:0;height:100%;overflow:hidden;background:#14060a}\ncanvas{display:block;touch-action:none;user-select:none}\n</style>\n</head>\n<body>\n<canvas id=\"c\"></canvas>\n<script>\nconst c=document.getElementById('c'),g=c.getContext('2d');\nlet W,H,G,y,vy,rocks,gap,score,t,dead,blood,splats,next;\nfunction size(){W=c.width=innerWidth;H=c.height=innerHeight;G=H*.72}\naddEventListener('resize',size);size();\nfunction reset(){y=vy=score=t=dead=0;rocks=[];blood=[];splats=[];gap=130;next=1.5}\nfunction tap(){if(dead>2){reset();return}if(!dead&&y===0)vy=620}\nc.onpointerdown=tap;\nonkeydown=e=>{if([' ','ArrowUp','Enter'].includes(e.key)){e.preventDefault();tap()}};\nconst R=(x,y,w,h,col)=>{g.fillStyle=col;g.fillRect(x,y,w,h)};\nconst C=(x,y,r,col)=>{g.fillStyle=col;g.beginPath();g.arc(x,y,r,0,7);g.fill()};\nconst T=(s,y,n,col)=>{g.fillStyle=col;g.font='bold '+n+'px Tahoma';g.textAlign='center';g.direction='rtl';g.fillText(s,W/2,y)};\nfunction spray(x,y,n){for(let i=0;i<n;i++)blood.push({x,y,vx:(Math.random()-.4)*700,vy:-Math.random()*700,r:2+Math.random()*7})}\nfunction monster(x){const open=dead?18+Math.abs(Math.sin(t*14))*30:14+Math.sin(t*8)*6,b=G-70+Math.sin(t*9)*6;\n C(x,b,62,'#3d0a12');R(x-40,b+40,18,32,'#3d0a12');R(x+18,b+40,18,32,'#3d0a12');\n for(const s of[-1,1]){g.fillStyle='#d8c9a8';g.beginPath();g.moveTo(x+s*25,b-50);g.lineTo(x+s*58,b-100);g.lineTo(x+s*48,b-35);g.fill()}\n C(x+10,b-24,9,'#ffea00');C(x+38,b-22,9,'#ffea00');R(x+10,b-28,3,9,'#000');R(x+39,b-26,3,9,'#000');\n R(x+2,b,58,open,'#000');for(let i=0;i<6;i++){g.fillStyle=dead?'#ffb3b3':'#fff';g.beginPath();g.moveTo(x+2+i*10,b);g.lineTo(x+7+i*10,b+12);g.lineTo(x+12+i*10,b);g.fill();R(x+5+i*10,b+open-7,4,7,'#eee')}}\nlet last=0;\nfunction loop(now){const dt=Math.min(.033,(now-last)/1000||0);last=now;t+=dt;\n const px=Math.max(150,W*.35),speed=300+score*9;\n if(!dead){vy-=1700*dt;y=Math.max(0,y+vy*dt);if(y===0)vy=0;\n  gap=Math.min(130,gap+4*dt);\n  if((next-=dt)<0){rocks.push({x:W+30,h:28+Math.random()*30});next=1+Math.random()*.9}\n  for(const r of rocks){r.x-=speed*dt;if(!r.hit&&Math.abs(r.x-px)<24&&y<r.h-6){r.hit=1;gap-=55;spray(px,G-30,15)}\n   if(!r.done&&r.x<px-30){r.done=1;score++}}\n  rocks=rocks.filter(r=>r.x>-40);\n  if(gap<=40){dead=.01;spray(px,G-40,220)}\n }else{dead+=dt;if(dead<1.6&&Math.random()<.5)spray(px,G-40,8)}\n g.save();if(dead&&dead<1.5)g.translate((Math.random()-.5)*26,(Math.random()-.5)*26);\n R(-30,-30,W+60,H+60,'#1c070d');C(W*.8,H*.18,40,'#b3121f');R(-30,G,W+60,H,'#3a1c14');\n for(const r of rocks){g.fillStyle='#8a8f98';g.beginPath();g.moveTo(r.x-18,G);g.lineTo(r.x,G-r.h);g.lineTo(r.x+18,G);g.fill()}\n for(const b of blood){b.vy+=1400*dt;b.x+=b.vx*dt;b.y+=b.vy*dt;if(b.y>G+Math.random()*40){splats.push(b);b.dead=1}}\n blood=blood.filter(b=>!b.dead);if(splats.length>350)splats.splice(0,splats.length-350);\n for(const s of splats){g.fillStyle='#8b0000';g.beginPath();g.ellipse(s.x,s.y,s.r*2.2,s.r*.6,0,0,7);g.fill()}\n const base=G-y;\n if(!dead){const s=y?0:Math.sin(t*18)*7;R(px-16,base-38,9,20,'#9aa3b5');R(px-9,base-14,7,14+s/2,'#fff');R(px+3,base-14,7,14-s/2,'#fff');R(px-11,base-38,23,26,'#fff');C(px,base-47,13,'#fff');C(px+4,base-47,8,'#1d3557')}\n else{const d=Math.min(dead,.8);C(px+d*170,G-12-Math.sin(d*4)*90,13,'#fff');C(px+d*170,G-12-Math.sin(d*4)*90,7,'#7a0000');R(px-d*60,G-8,26,8,'#eee');R(px+d*70,G-6,16,6,'#eee');R(px+d*20,G-9,7,9,'#b00')}\n for(const b of blood)C(b.x,b.y,b.r,'#c1121f');\n monster(dead?Math.min(px-35,px-130+dead*300):px-gap-20);\n g.restore();\n if(dead){R(0,0,W,H,'rgba(140,0,0,'+Math.max(.3,.8-dead)+')');T('تیکه‌پاره‌ت کرد!',H*.3,34,'#fff');if(dead>2)T('برای انتقام لمس کن',H*.3+40,17,'#fff')}\n else{T('فرار: '+score,34,18,'#fff');if(t<4)T('لمس کن تا بپری، دیو پشت سرته!',H*.3,18,'#fff')}\n requestAnimationFrame(loop)}\nreset();requestAnimationFrame(loop);\n</script>\n</body>\n</html>\n",
	setup: `<!DOCTYPE html>
<html lang="fa" dir="rtl" class="dark">
<head>
	<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg%20viewBox%3D%220%200%2064%2064%22%20width%3D%2264%22%20height%3D%2264%22%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20aria-hidden%3D%22true%22%3E%3Cdefs%3E%3ClinearGradient%20id%3D%22alg%22%20x1%3D%220%22%20y1%3D%220%22%20x2%3D%221%22%20y2%3D%221%22%3E%3Cstop%20offset%3D%220%22%20stop-color%3D%22%2322d3ee%22%2F%3E%3Cstop%20offset%3D%22.55%22%20stop-color%3D%22%236366f1%22%2F%3E%3Cstop%20offset%3D%221%22%20stop-color%3D%22%23a855f7%22%2F%3E%3C%2FlinearGradient%3E%3C%2Fdefs%3E%3Crect%20width%3D%2264%22%20height%3D%2264%22%20rx%3D%2216%22%20fill%3D%22url(%23alg)%22%2F%3E%3Cpath%20d%3D%22M20%2047%20L32%2017%20L44%2047%22%20fill%3D%22none%22%20stroke%3D%22%23fff%22%20stroke-width%3D%225%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%2F%3E%3Cpath%20d%3D%22M25.5%2037%20H38.5%22%20stroke%3D%22%23fff%22%20stroke-width%3D%225%22%20stroke-linecap%3D%22round%22%2F%3E%3Ccircle%20cx%3D%2232%22%20cy%3D%2212.5%22%20r%3D%223.5%22%20fill%3D%22%23fff%22%20opacity%3D%22.92%22%2F%3E%3C%2Fsvg%3E">
	<meta charset="UTF-8">
	<meta name="viewport" content="width=device-width, initial-scale=1.0">
	<title>تعریف رمز عبور پـنـل</title>
	${COMMON_HEAD}
${ALIS_SKIN}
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
	<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg%20viewBox%3D%220%200%2064%2064%22%20width%3D%2264%22%20height%3D%2264%22%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20aria-hidden%3D%22true%22%3E%3Cdefs%3E%3ClinearGradient%20id%3D%22alg%22%20x1%3D%220%22%20y1%3D%220%22%20x2%3D%221%22%20y2%3D%221%22%3E%3Cstop%20offset%3D%220%22%20stop-color%3D%22%2322d3ee%22%2F%3E%3Cstop%20offset%3D%22.55%22%20stop-color%3D%22%236366f1%22%2F%3E%3Cstop%20offset%3D%221%22%20stop-color%3D%22%23a855f7%22%2F%3E%3C%2FlinearGradient%3E%3C%2Fdefs%3E%3Crect%20width%3D%2264%22%20height%3D%2264%22%20rx%3D%2216%22%20fill%3D%22url(%23alg)%22%2F%3E%3Cpath%20d%3D%22M20%2047%20L32%2017%20L44%2047%22%20fill%3D%22none%22%20stroke%3D%22%23fff%22%20stroke-width%3D%225%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%2F%3E%3Cpath%20d%3D%22M25.5%2037%20H38.5%22%20stroke%3D%22%23fff%22%20stroke-width%3D%225%22%20stroke-linecap%3D%22round%22%2F%3E%3Ccircle%20cx%3D%2232%22%20cy%3D%2212.5%22%20r%3D%223.5%22%20fill%3D%22%23fff%22%20opacity%3D%22.92%22%2F%3E%3C%2Fsvg%3E">
	<meta charset="UTF-8">
	<meta name="viewport" content="width=device-width, initial-scale=1.0">
	<title>ورود به پــنــل مدیریت</title>
	${COMMON_HEAD}
${ALIS_SKIN}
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
	<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg%20viewBox%3D%220%200%2064%2064%22%20width%3D%2264%22%20height%3D%2264%22%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20aria-hidden%3D%22true%22%3E%3Cdefs%3E%3ClinearGradient%20id%3D%22alg%22%20x1%3D%220%22%20y1%3D%220%22%20x2%3D%221%22%20y2%3D%221%22%3E%3Cstop%20offset%3D%220%22%20stop-color%3D%22%2322d3ee%22%2F%3E%3Cstop%20offset%3D%22.55%22%20stop-color%3D%22%236366f1%22%2F%3E%3Cstop%20offset%3D%221%22%20stop-color%3D%22%23a855f7%22%2F%3E%3C%2FlinearGradient%3E%3C%2Fdefs%3E%3Crect%20width%3D%2264%22%20height%3D%2264%22%20rx%3D%2216%22%20fill%3D%22url(%23alg)%22%2F%3E%3Cpath%20d%3D%22M20%2047%20L32%2017%20L44%2047%22%20fill%3D%22none%22%20stroke%3D%22%23fff%22%20stroke-width%3D%225%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%2F%3E%3Cpath%20d%3D%22M25.5%2037%20H38.5%22%20stroke%3D%22%23fff%22%20stroke-width%3D%225%22%20stroke-linecap%3D%22round%22%2F%3E%3Ccircle%20cx%3D%2232%22%20cy%3D%2212.5%22%20r%3D%223.5%22%20fill%3D%22%23fff%22%20opacity%3D%22.92%22%2F%3E%3C%2Fsvg%3E">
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
${ALIS_SKIN}
</head>
<body class="bg-gray-50 dark:bg-amoled-bg text-gray-900 dark:text-zinc-100 min-h-screen transition-colors duration-200">
	<canvas id="waves" class="bg-canvas"></canvas>
	<header class="border-b border-gray-200 dark:border-amoled-border bg-white/95 dark:bg-amoled-card/95 px-4 py-4 relative z-10">
		<div class="max-w-6xl mx-auto flex flex-col md:flex-row justify-between items-center gap-4">
			<div class="flex flex-row flex-wrap justify-center items-center gap-3 w-full md:w-auto">
				<h1 class="text-lg font-bold flex items-center gap-2" dir="ltr">
					<svg viewBox="0 0 64 64" width="26" height="26" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" style="display:inline-block;vertical-align:middle"><defs><linearGradient id="alg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#22d3ee"/><stop offset=".55" stop-color="#6366f1"/><stop offset="1" stop-color="#a855f7"/></linearGradient></defs><rect width="64" height="64" rx="16" fill="url(#alg)"/><path d="M20 47 L32 17 L44 47" fill="none" stroke="#fff" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/><path d="M25.5 37 H38.5" stroke="#fff" stroke-width="5" stroke-linecap="round"/><circle cx="32" cy="12.5" r="3.5" fill="#fff" opacity=".92"/></svg> A L I S
					<span id="panel-version" class="text-xs px-2 py-0.5 font-semibold bg-blue-100 text-blue-800 dark:bg-blue-900/30 dark:text-blue-400 rounded-full">v4.6.3</span>
				</h1>
				
			</div>
			<div class="flex flex-col items-center gap-2 w-full md:w-auto mt-2 md:mt-0">
			<div class="flex items-center justify-center flex-wrap gap-3 w-full md:w-auto">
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
				<button onclick="openThemeModal()" class="p-2 rounded-md bg-purple-50 dark:bg-purple-950/30 border border-purple-200 dark:border-purple-900 hover:bg-purple-100 dark:hover:bg-purple-900/50 transition-all duration-200 text-purple-600 dark:text-purple-400 shadow-sm" title="پوسته و فونت">
					<svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M7 21a4 4 0 01-4-4V5a2 2 0 012-2h4a2 2 0 012 2v12a4 4 0 01-4 4zm0 0h12a2 2 0 002-2v-4a2 2 0 00-2-2h-2.343M11 7.343l1.657-1.657a2 2 0 012.828 0l2.829 2.829a2 2 0 010 2.828l-8.486 8.485M7 17h.01"></path></svg>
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
				
				<button onclick="stThemeModal()" type="button" class="p-2 rounded-md bg-cyan-950/30 border border-cyan-900 text-cyan-400 shadow-sm" title="تم صفحه وضعیت"><span class="w-5 h-5 flex items-center justify-center">🎨</span></button>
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
				<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M12 3l1.9 5.6 5.6 1.9-5.6 1.9L12 18l-1.9-5.6-5.6-1.9 5.6-1.9z"></path></svg>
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
							<option value="online">✦ آنلاین</option>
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
								<label class="block text-[11px] font-bold text-gray-500 dark:text-zinc-400">Path (مسیر اختصاصی کاربر)</label>
								<button type="button" onclick="alisFillOne('path')" class="text-[10px] font-bold text-blue-600 dark:text-blue-400">🎲 تصادفی</button>
							</div>
							<input type="text" id="um-path" dir="ltr" maxlength="32" spellcheck="false" class="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/50 text-xs font-mono font-semibold text-gray-800 dark:text-zinc-100 shadow-sm">
						</div>
					</div>
					<div>
						<label class="block text-[11px] font-bold text-gray-500 dark:text-zinc-400 mb-1">یادداشت (اختیاری)</label>
						<input type="text" id="um-note" maxlength="300" placeholder="مثلاً: دوست علی - اشتراک ماهانه" class="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/50 text-xs font-semibold text-gray-800 dark:text-zinc-100 shadow-sm">
					</div>
										<div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
						<div>
							<label class="block text-[11px] font-bold text-gray-500 dark:text-zinc-400 mb-1">Group (گروه)</label>
							<input type="text" id="um-group" maxlength="60" placeholder="e.g. customer-a" class="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/50 text-xs font-semibold text-gray-800 dark:text-zinc-100 shadow-sm">
						</div>
						<div>
							<label class="block text-[11px] font-bold text-gray-500 dark:text-zinc-400 mb-1">Host Rule Override (خالی = قانون اینباند)</label>
							<input type="text" id="um-host-override" dir="ltr" spellcheck="false" placeholder="example.com" class="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/50 text-xs font-semibold text-gray-800 dark:text-zinc-100 shadow-sm font-mono">
						</div>
						<div class="sm:col-span-2">
							<div class="flex items-center justify-between mb-1">
								<label class="block text-[11px] font-bold text-gray-500 dark:text-zinc-400">Subscription ID (توکن ساب‌لینک)</label>
								<button type="button" onclick="alisFillOne('subid')" class="text-[10px] font-bold text-blue-600 dark:text-blue-400">🎲 تصادفی</button>
							</div>
							<input type="text" id="um-subid" dir="ltr" spellcheck="false" maxlength="64" class="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/50 text-xs font-semibold text-gray-800 dark:text-zinc-100 shadow-sm font-mono">
						</div>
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
										<div class="grid grid-cols-2 gap-3">
						<div>
							<label class="block text-[11px] font-bold text-gray-500 dark:text-zinc-400 mb-1">HWID Limit (تعداد دستگاه)</label>
							<input type="number" id="um-hwid" min="0" step="1" placeholder="نامحدود" class="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/50 text-xs font-semibold text-gray-800 dark:text-zinc-100 shadow-sm">
						</div>
						<div>
							<label class="block text-[11px] font-bold text-gray-500 dark:text-zinc-400 mb-1">Traffic Reset</label>
							<select id="um-reset-mode" onchange="alisApplyResetMode(this.value)" class="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/50 text-xs font-semibold text-gray-800 dark:text-zinc-100 shadow-sm cursor-pointer">
								<option value="never">Never</option>
								<option value="daily">Daily</option>
								<option value="weekly">Weekly</option>
								<option value="monthly">Monthly</option>
								<option value="custom">Custom (جزئیات پایین)</option>
							</select>
						</div>
					</div>
					<p class="text-[10px] font-medium text-gray-500 dark:text-zinc-400 -mt-1">HWID فقط وقتی کار می‌کنه که کلاینت هدر x-hwid بفرسته (Happ، Hiddify، Streisand و v2rayTun). کلاینت‌هایی که نفرستن محدود نمی‌شن.</p>
					<label class="flex items-center justify-between gap-3 cursor-pointer select-none p-2.5 rounded-lg border border-gray-200 dark:border-amoled-border bg-white dark:bg-slate-900">
						<span class="text-[11px] font-bold text-gray-700 dark:text-zinc-300">Auto renewal (با تموم‌شدن مدت، خودکار تمدید + صفر شدن حجم)</span>
						<span class="relative inline-flex items-center">
							<input type="checkbox" id="um-auto-renew" class="sr-only peer">
							<span class="w-9 h-5 bg-gray-200 rounded-full peer dark:bg-zinc-700 peer-checked:bg-emerald-600 transition-colors"></span>
							<span class="absolute top-[2px] right-[2px] w-4 h-4 bg-white rounded-full transition-transform peer-checked:-translate-x-4"></span>
						</span>
					</label>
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
				<button type="button" id="um-clone-btn" onclick="cloneCurrentUser()" class="hidden px-4 py-2.5 bg-transparent border-2 border-blue-500 text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-900/20 font-bold rounded-xl text-sm transition">📄 کپی کاربر</button>
				<button type="button" onclick="closeUserModal()" class="px-5 py-2.5 bg-transparent border-2 border-red-500 text-red-600 dark:text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20 font-bold rounded-xl text-sm transition">انصراف</button>
			</div>
		</form>
	</div>
</div>
<div id="theme-modal" class="fixed inset-0 z-50 flex items-center justify-center p-3 bg-black/75 backdrop-blur-sm opacity-0 pointer-events-none transition-opacity duration-200 ease-out">
	<div class="w-full max-w-md bg-white dark:bg-amoled-card border border-gray-200 dark:border-amoled-border rounded-2xl shadow-2xl overflow-hidden transition-[opacity,transform] duration-200 opacity-0 scale-95 ease-out transform-gpu">
		<div class="px-5 py-4 border-b border-gray-200 dark:border-amoled-border flex justify-between items-center bg-gray-50/70 dark:bg-amoled-bg/60">
			<h3 class="font-black text-gray-900 dark:text-zinc-100 text-sm">🎨 پوسته، فونت و اندازه</h3>
			<button type="button" onclick="closeThemeModal()" class="p-2 rounded-lg border-2 border-red-500 text-red-600 dark:text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20 transition-all"><svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"></path></svg></button>
		</div>
		<div class="p-5 space-y-5">
			<div>
				<p class="text-[11px] font-black text-gray-600 dark:text-zinc-300 mb-2">پالت رنگ حالت تاریک</p>
				<div class="grid grid-cols-3 gap-2"><button type="button" id="theme-sw-obsidian" onclick="alisSetTheme('obsidian')" class="flex flex-col items-center gap-1.5 p-2 rounded-xl border-2 border-transparent transition"><span class="w-12 h-12 rounded-xl border border-gray-400/40 flex items-end justify-end p-1" style="background:rgb(0 1 5)"><span class="w-6 h-6 rounded-lg" style="background:rgb(4 9 20)"></span></span><span class="text-[10px] font-bold text-gray-700 dark:text-zinc-300">Obsidian</span></button><button type="button" id="theme-sw-oled" onclick="alisSetTheme('oled')" class="flex flex-col items-center gap-1.5 p-2 rounded-xl border-2 border-transparent transition"><span class="w-12 h-12 rounded-xl border border-gray-400/40 flex items-end justify-end p-1" style="background:rgb(0 0 0)"><span class="w-6 h-6 rounded-lg" style="background:rgb(8 8 8)"></span></span><span class="text-[10px] font-bold text-gray-700 dark:text-zinc-300">OLED</span></button><button type="button" id="theme-sw-slate" onclick="alisSetTheme('slate')" class="flex flex-col items-center gap-1.5 p-2 rounded-xl border-2 border-transparent transition"><span class="w-12 h-12 rounded-xl border border-gray-400/40 flex items-end justify-end p-1" style="background:rgb(10 16 29)"><span class="w-6 h-6 rounded-lg" style="background:rgb(15 23 42)"></span></span><span class="text-[10px] font-bold text-gray-700 dark:text-zinc-300">Slate</span></button><button type="button" id="theme-sw-dusk" onclick="alisSetTheme('dusk')" class="flex flex-col items-center gap-1.5 p-2 rounded-xl border-2 border-transparent transition"><span class="w-12 h-12 rounded-xl border border-gray-400/40 flex items-end justify-end p-1" style="background:rgb(21 17 16)"><span class="w-6 h-6 rounded-lg" style="background:rgb(30 24 22)"></span></span><span class="text-[10px] font-bold text-gray-700 dark:text-zinc-300">Dusk</span></button><button type="button" id="theme-sw-forest" onclick="alisSetTheme('forest')" class="flex flex-col items-center gap-1.5 p-2 rounded-xl border-2 border-transparent transition"><span class="w-12 h-12 rounded-xl border border-gray-400/40 flex items-end justify-end p-1" style="background:rgb(4 12 9)"><span class="w-6 h-6 rounded-lg" style="background:rgb(8 22 17)"></span></span><span class="text-[10px] font-bold text-gray-700 dark:text-zinc-300">Forest</span></button><button type="button" id="theme-sw-violet" onclick="alisSetTheme('violet')" class="flex flex-col items-center gap-1.5 p-2 rounded-xl border-2 border-transparent transition"><span class="w-12 h-12 rounded-xl border border-gray-400/40 flex items-end justify-end p-1" style="background:rgb(9 5 18)"><span class="w-6 h-6 rounded-lg" style="background:rgb(17 10 33)"></span></span><span class="text-[10px] font-bold text-gray-700 dark:text-zinc-300">Violet</span></button></div>
			</div>
			<div>
				<p class="text-[11px] font-black text-gray-600 dark:text-zinc-300 mb-2">فونت</p>
				<select id="theme-font" onchange="alisSetFont(this.value)" class="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg text-xs font-semibold text-gray-800 dark:text-zinc-100 cursor-pointer">
					<option value="vazir">Vazirmatn (پیش‌فرض)</option><option value="system">فونت سیستم</option><option value="tahoma">Tahoma</option><option value="mono">Monospace</option>
				</select>
			</div>
			<div>
				<div class="flex items-center justify-between mb-2"><p class="text-[11px] font-black text-gray-600 dark:text-zinc-300">اندازه‌ی متن</p><span id="theme-fs-label" class="text-[11px] font-mono font-bold text-gray-500 dark:text-zinc-400">16px</span></div>
				<input type="range" id="theme-fs" min="13" max="19" step="1" value="16" oninput="alisSetFs(this.value)" class="w-full" style="accent-color:#6366f1">
			</div>
			<button type="button" onclick="alisResetTheme()" class="w-full py-2 rounded-lg border-2 border-gray-300 dark:border-zinc-700 text-xs font-bold text-gray-700 dark:text-zinc-300 hover:bg-gray-50 dark:hover:bg-zinc-800">بازگشت به پیش‌فرض</button>
		</div>
	</div>
</div>
<div id="pwa-install-modal" class="fixed inset-0 z-[120] flex items-center justify-center p-4 bg-black/70 opacity-0 pointer-events-none transition-opacity duration-200 ease-out">
	<div class="w-full max-w-sm bg-white dark:bg-amoled-card border border-green-500/40 rounded-2xl shadow-2xl p-6 transform transition-all scale-95 opacity-0 duration-200 text-center relative overflow-hidden">
		<div class="absolute -right-12 -top-12 w-32 h-32 bg-green-500/10 rounded-full blur-2xl pointer-events-none"></div>
		<div class="flex justify-between items-center mb-4 relative z-10">
			<h3 class="text-sm font-black text-gray-900 dark:text-white flex items-center gap-2">
				<span class="text-lg">📲</span>
				<span id="pwa-modal-title">راهنمای نصب اپلیکیشن علیرضا</span>
			</h3>
			<button onclick="togglePwaModal(false)" class="p-1 rounded-md text-gray-400 hover:text-red-500 cursor-pointer transition">
				<svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"></path></svg>
			</button>
		</div>
		<div class="flex items-center gap-3 p-3 bg-green-50/50 dark:bg-green-900/10 rounded-xl border border-green-200/70 dark:border-green-800/50 mb-4 text-right">
			<div class="w-11 h-11 rounded-xl bg-green-50 dark:bg-green-950/60 border-2 border-green-500 flex items-center justify-center text-green-600 dark:text-green-400 flex-shrink-0 shadow-md">
				<svg class="w-6 h-6 text-green-600 dark:text-green-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M12 3l1.9 5.6 5.6 1.9-5.6 1.9L12 18l-1.9-5.6-5.6-1.9 5.6-1.9z"></path></svg>
			</div>
			<div>
				<h4 class="text-xs font-black text-gray-900 dark:text-white">پنل علیرضا</h4>
				<span class="text-[10px] text-gray-500 dark:text-zinc-400 block">اپلیکیشن پیشرفته و مستقل وب (PWA)</span>
			</div>
		</div>
		<div id="pwa-instructions-list" class="space-y-2.5 text-right text-xs text-gray-700 dark:text-zinc-300 font-medium leading-relaxed select-none mb-5 max-h-48 overflow-y-auto pr-1">
		</div>
		<button onclick="togglePwaModal(false)" class="w-full py-2.5 bg-transparent border-2 border-green-600 text-green-700 hover:bg-green-900/20 hover:text-green-800 dark:border-green-500 dark:text-green-400 dark:hover:bg-green-900/40 dark:hover:text-green-300 font-bold rounded-xl text-xs transition shadow-sm cursor-pointer active:scale-95">متوجه شدم</button>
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
							<button type="button" onclick="switchUserTab('tab-stream')" id="tab-btn-stream" class="user-modal-tab-btn flex-1 md:flex-initial flex flex-col sm:flex-row items-center justify-center sm:justify-start gap-1 sm:gap-3 p-1.5 sm:p-3 rounded-xl transition text-center sm:text-right cursor-pointer select-none bg-transparent hover:bg-gray-100 dark:hover:bg-amoled-input/50 border border-transparent text-gray-600 dark:text-zinc-400 font-medium">
								<div class="flex-shrink-0 w-4 h-4 sm:w-8 sm:h-8 rounded sm:rounded-lg flex items-center justify-center bg-gray-200/60 dark:bg-slate-900 text-gray-500 dark:text-zinc-400">
									<svg class="w-3 h-3 sm:w-4 sm:h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 9l4-4 4 4m0 6l-4 4-4-4"></path></svg>
								</div>
								<div class="hidden sm:block text-right">
									<div class="text-xs font-black">Stream</div>
									<div class="text-[10px] opacity-75 font-normal">ترنسمیشن، Host، Path، Sockopt</div>
								</div>
								<span class="sm:hidden text-[10px] sm:text-xs font-bold whitespace-nowrap">Stream</span>
							</button>
							<button type="button" onclick="switchUserTab('tab-security')" id="tab-btn-security" class="user-modal-tab-btn flex-1 md:flex-initial flex flex-col sm:flex-row items-center justify-center sm:justify-start gap-1 sm:gap-3 p-1.5 sm:p-3 rounded-xl transition text-center sm:text-right cursor-pointer select-none bg-transparent hover:bg-gray-100 dark:hover:bg-amoled-input/50 border border-transparent text-gray-600 dark:text-zinc-400 font-medium">
								<div class="flex-shrink-0 w-4 h-4 sm:w-8 sm:h-8 rounded sm:rounded-lg flex items-center justify-center bg-gray-200/60 dark:bg-slate-900 text-gray-500 dark:text-zinc-400">
									<svg class="w-3 h-3 sm:w-4 sm:h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12l2 2 4-4m5.6-4A12 12 0 0112 3a12 12 0 01-8.6 3.2A12 12 0 003 12c0 5.6 3.8 10.3 9 11.6 5.2-1.3 9-6 9-11.6 0-1.7-.3-3.3-.4-4.9z"></path></svg>
								</div>
								<div class="hidden sm:block text-right">
									<div class="text-xs font-black">Security</div>
									<div class="text-[10px] opacity-75 font-normal">TLS، SNI، ALPN، ECH</div>
								</div>
								<span class="sm:hidden text-[10px] sm:text-xs font-bold whitespace-nowrap">Security</span>
							</button>
							<button type="button" onclick="switchUserTab('tab-ports-network')" id="tab-btn-ports-network" class="user-modal-tab-btn flex-1 md:flex-initial flex flex-col sm:flex-row items-center justify-center sm:justify-start gap-1 sm:gap-3 p-1.5 sm:p-3 rounded-xl transition text-center sm:text-right cursor-pointer select-none bg-transparent hover:bg-gray-100 dark:hover:bg-amoled-input/50 border border-transparent text-gray-600 dark:text-zinc-400 font-medium">
								<div class="flex-shrink-0 w-4 h-4 sm:w-8 sm:h-8 rounded sm:rounded-lg flex items-center justify-center bg-gray-200/60 dark:bg-slate-900 text-gray-500 dark:text-zinc-400">
									<svg class="w-3 h-3 sm:w-4 sm:h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M21 12a9 9 0 01-9 9m9-9a9 9 0 00-9-9m9 9H3m9 9a9 9 0 01-9-9m9 9c1.657 0 3-4.03 3-9s-1.343-9-3-9m0 18c-1.657 0-3-4.03-3-9s1.343-9 3-9m-9 9a9 9 0 019-9"></path></svg>
								</div>
								<div class="hidden sm:block text-right">
									<div class="text-xs font-black">شبکه، پورت و آی‌پی</div>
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
									<label class="text-xs font-black text-gray-700 dark:text-zinc-200 flex items-center gap-1.5"><span class="w-2 h-2 rounded-full bg-blue-500"></span>Remark (نام اینباند)</label>
									<button type="button" onclick="autoFillUsernameFromCountry()" class="text-[10px] font-bold text-blue-600 dark:text-blue-400">🎲 نام پیشنهادی</button>
								</div>
								<input type="text" id="input-name" maxlength="60" placeholder="مثلاً: nl1 یا هر اسمی، حتی با شکلک 😎" class="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/50 text-sm font-semibold text-gray-800 dark:text-zinc-100 shadow-sm">
								<div>
									<label class="block text-[11px] font-bold text-gray-500 dark:text-zinc-400 mb-1">Protocol</label>
									<select id="input-protocol" onchange="syncProtocolBoxes()" class="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/50 text-xs font-semibold text-gray-800 dark:text-zinc-100 shadow-sm cursor-pointer">
										<option value="vless" selected>vless</option>
										<option value="trojan">trojan</option>
										<option value="shadowsocks">shadowsocks (فقط WebSocket)</option>
										<option value="both">vless + trojan (هر دو در یک اینباند)</option>
									</select>
									<input type="checkbox" id="input-proto-vless" checked class="hidden">
									<input type="checkbox" id="input-proto-trojan" class="hidden">
									<p class="mt-1 text-[10px] font-medium text-gray-500 dark:text-zinc-400">VMess پشتیبانی نمی‌شه: ورکر کلودفلر VLESS، Trojan و Shadowsocks رو سرو می‌کنه.</p>
								</div>
								<div>
									<label class="block text-[11px] font-bold text-gray-500 dark:text-zinc-400 mb-1">Address (آدرس اتصال در کانفیگ؛ خالی = دامنه‌ی همین پنل)</label>
									<input type="text" id="input-address" dir="ltr" spellcheck="false" placeholder="" class="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/50 text-xs font-mono font-semibold text-gray-800 dark:text-zinc-100 shadow-sm">
									<p class="mt-1 text-[10px] font-medium text-gray-500 dark:text-zinc-400">اگه آی‌پی تمیز هم پر کنی، آی‌پی‌های تمیز اولویت دارن.</p>
								</div>
								<div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
									<div>
										<label class="block text-[11px] font-bold text-gray-500 dark:text-zinc-400 mb-1">Subscription sort order</label>
										<input type="number" id="input-sort-order" min="0" step="1" value="1" class="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/50 text-xs font-semibold text-gray-800 dark:text-zinc-100 shadow-sm">
									</div>
									<div class="flex items-end">
										<label class="flex items-center justify-between gap-3 p-2.5 rounded-lg border border-gray-200 dark:border-amoled-border bg-white dark:bg-slate-900 cursor-pointer">
	<span class="text-[11px] font-bold text-gray-700 dark:text-zinc-300">Exclude from subscriptions (مخفی از ساب)</span>
	<span class="relative inline-flex items-center">
		<input type="checkbox" id="input-exclude-sub"  class="sr-only peer">
		<span class="w-8 h-4 bg-gray-200 rounded-full peer dark:bg-zinc-700 peer-checked:bg-purple-500 transition-colors"></span>
		<span class="absolute top-[2px] right-[2px] w-3 h-3 bg-white rounded-full transition-transform peer-checked:-translate-x-4"></span>
	</span>
</label>
									</div>
								</div>
							</div>
							<div class="p-4 bg-gray-50/70 dark:bg-amoled-input/30 border border-gray-200/70 dark:border-amoled-border rounded-xl space-y-3">
								<label class="text-xs font-black text-gray-700 dark:text-zinc-200 flex items-center gap-1.5"><span class="w-2 h-2 rounded-full bg-red-500"></span>فیلتر محتوا</label>
								<div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
									<label class="flex items-center justify-between gap-3 p-2.5 rounded-lg border border-gray-200 dark:border-amoled-border bg-white dark:bg-slate-900 cursor-pointer">
	<span class="text-[11px] font-bold text-gray-700 dark:text-zinc-300">🔞 مسدودسازی سایت‌های غیراخلاقی</span>
	<span class="relative inline-flex items-center">
		<input type="checkbox" id="input-block-porn"  class="sr-only peer">
		<span class="w-8 h-4 bg-gray-200 rounded-full peer dark:bg-zinc-700 peer-checked:bg-red-500 transition-colors"></span>
		<span class="absolute top-[2px] right-[2px] w-3 h-3 bg-white rounded-full transition-transform peer-checked:-translate-x-4"></span>
	</span>
</label>
									<label class="flex items-center justify-between gap-3 p-2.5 rounded-lg border border-gray-200 dark:border-amoled-border bg-white dark:bg-slate-900 cursor-pointer">
	<span class="text-[11px] font-bold text-gray-700 dark:text-zinc-300">🚫 مسدودسازی تبلیغات اینترنتی</span>
	<span class="relative inline-flex items-center">
		<input type="checkbox" id="input-block-ads"  class="sr-only peer">
		<span class="w-8 h-4 bg-gray-200 rounded-full peer dark:bg-zinc-700 peer-checked:bg-amber-500 transition-colors"></span>
		<span class="absolute top-[2px] right-[2px] w-3 h-3 bg-white rounded-full transition-transform peer-checked:-translate-x-4"></span>
	</span>
</label>
								</div>
							</div>
						</div>
						<div id="tab-stream" class="user-tab-panel hidden space-y-4">
							<div class="p-4 bg-gray-50/70 dark:bg-amoled-input/30 border border-gray-200/70 dark:border-amoled-border rounded-xl space-y-3">
								
								<div>
									<label class="block text-[11px] font-bold text-gray-500 dark:text-zinc-400 mb-1">Host (هدر WebSocket؛ خالی = دامنه‌ی همین پنل)</label>
									<input type="text" id="input-ws-host" dir="ltr" spellcheck="false" class="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/50 text-xs font-mono font-semibold text-gray-800 dark:text-zinc-100 shadow-sm">
								</div>
								<div>
									<div class="flex items-center justify-between mb-1">
										<label class="block text-[11px] font-bold text-gray-500 dark:text-zinc-400">Path (پیشوند مسیر؛ بعدش مسیر اختصاصی هر کاربر اضافه می‌شه)</label>
										<div class="flex items-center gap-3"><label class="flex items-center gap-1 text-[10px] font-bold text-gray-600 dark:text-zinc-300 cursor-pointer"><input type="checkbox" id="input-ws-path-toggle" checked onchange="toggleWsPath(this.checked)" style="accent-color:#16a34a">فعال</label><button type="button" onclick="alisRandomWsPath()" class="text-[10px] font-bold text-blue-600 dark:text-blue-400">🎲 تصادفی</button></div>
									</div>
									<input type="text" id="input-ws-path" dir="ltr" spellcheck="false" maxlength="80" class="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/50 text-xs font-mono font-semibold text-gray-800 dark:text-zinc-100 shadow-sm">
								</div>
							</div>
							<div class="p-4 bg-gray-50/70 dark:bg-amoled-input/30 border border-gray-200/70 dark:border-amoled-border rounded-xl space-y-3">
								<label class="flex items-center justify-between gap-3 cursor-pointer select-none">
									<span class="text-xs font-black text-gray-700 dark:text-zinc-200 flex items-center gap-1.5"><span class="w-2 h-2 rounded-full bg-cyan-500"></span>Sockopt</span>
									<span class="relative inline-flex items-center">
										<input type="checkbox" id="input-sockopt-toggle" onchange="toggleSockoptBox(this.checked)" class="sr-only peer">
										<span class="w-9 h-5 bg-gray-200 rounded-full peer dark:bg-zinc-700 peer-checked:bg-cyan-600 transition-colors"></span>
										<span class="absolute top-[2px] right-[2px] w-4 h-4 bg-white rounded-full transition-transform peer-checked:-translate-x-4"></span>
									</span>
								</label>
								<p class="text-[10px] font-medium text-gray-500 dark:text-zinc-400">فقط روی خروجی Sing-box اثر داره؛ گزینه‌های سمت سرور (TProxy، Proxy Protocol، Congestion و...) توی ورکر کلودفلر معنی ندارن و نیومدن.</p>
								<div id="sockopt-box" class="hidden space-y-2">
									<label class="flex items-center justify-between gap-3 p-2.5 rounded-lg border border-gray-200 dark:border-amoled-border bg-white dark:bg-slate-900 cursor-pointer">
	<span class="text-[11px] font-bold text-gray-700 dark:text-zinc-300">TCP Fast Open</span>
	<span class="relative inline-flex items-center">
		<input type="checkbox" id="input-sockopt-tfo"  class="sr-only peer">
		<span class="w-8 h-4 bg-gray-200 rounded-full peer dark:bg-zinc-700 peer-checked:bg-cyan-500 transition-colors"></span>
		<span class="absolute top-[2px] right-[2px] w-3 h-3 bg-white rounded-full transition-transform peer-checked:-translate-x-4"></span>
	</span>
</label>
									<label class="flex items-center justify-between gap-3 p-2.5 rounded-lg border border-gray-200 dark:border-amoled-border bg-white dark:bg-slate-900 cursor-pointer">
	<span class="text-[11px] font-bold text-gray-700 dark:text-zinc-300">Multipath TCP</span>
	<span class="relative inline-flex items-center">
		<input type="checkbox" id="input-sockopt-mptcp"  class="sr-only peer">
		<span class="w-8 h-4 bg-gray-200 rounded-full peer dark:bg-zinc-700 peer-checked:bg-cyan-500 transition-colors"></span>
		<span class="absolute top-[2px] right-[2px] w-3 h-3 bg-white rounded-full transition-transform peer-checked:-translate-x-4"></span>
	</span>
</label>
									<div>
										<label class="block text-[11px] font-bold text-gray-500 dark:text-zinc-400 mb-1">Route Mark (فقط لینوکس/اندروید روت)</label>
										<input type="number" id="input-sockopt-mark" min="0" step="1" value="0" class="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/50 text-xs font-semibold text-gray-800 dark:text-zinc-100 shadow-sm">
									</div>
								</div>
							</div>
						</div>
						<div id="tab-security" class="user-tab-panel hidden space-y-4">
							<div class="p-4 bg-gray-50/70 dark:bg-amoled-input/30 border border-gray-200/70 dark:border-amoled-border rounded-xl space-y-3">
								<label class="text-xs font-black text-gray-700 dark:text-zinc-200 flex items-center gap-1.5"><span class="w-2 h-2 rounded-full bg-emerald-500"></span>Security: TLS (روی پورت‌های TLS)</label>
								<p class="text-[10px] font-medium text-gray-500 dark:text-zinc-400">Reality توی ورکر کلودفلر ممکن نیست (سرور باید خودش دست‌دهی TLS رو بسازه)، برای همین فقط TLS هست. روی پورت‌های بدون TLS (۸۰ و...) این تنظیمات اعمال نمی‌شن.</p>
								<div>
									<label class="block text-[11px] font-bold text-gray-500 dark:text-zinc-400 mb-1">SNI (خالی = دامنه‌ی همین پنل)</label>
									<input type="text" id="input-sni" dir="ltr" spellcheck="false" class="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/50 text-xs font-mono font-semibold text-gray-800 dark:text-zinc-100 shadow-sm">
								</div>
								<div>
									<label class="block text-[11px] font-bold text-gray-500 dark:text-zinc-400 mb-1">uTLS (فینگرپرینت)</label>
									<select id="fingerprint-select" class="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/50 text-xs font-semibold text-gray-800 dark:text-zinc-100 shadow-sm cursor-pointer">
										<option value="chrome" selected>🌐 Chrome</option>
										<option value="firefox">🦊 Firefox</option>
										<option value="safari">🧭 Safari</option>
										<option value="ios">📱 iOS</option>
										<option value="android">🤖 Android</option>
										<option value="edge">🌀 Edge</option>
										<option value="360">🔒 360 Browser</option>
										<option value="qq">💬 QQ Browser</option>
										<option value="random">🎲 Random</option>
										<option value="randomized">🎭 Dynamic</option>
										<option value="unsafe">🚀 Unsafe</option>
									</select>
								</div>
								<div>
									<label class="block text-[11px] font-bold text-gray-500 dark:text-zinc-400 mb-1">ALPN (هیچکدوم = پیش‌فرض کلاینت)</label>
									<div class="flex flex-wrap gap-2">
										<label class="flex items-center gap-2 px-3 py-2 rounded-lg border border-gray-200 dark:border-amoled-border bg-white dark:bg-slate-900 cursor-pointer"><input type="checkbox" id="input-alpn-h3"  style="accent-color:#16a34a"><span class="text-[11px] font-mono font-bold text-gray-700 dark:text-zinc-300">h3</span></label><label class="flex items-center gap-2 px-3 py-2 rounded-lg border border-gray-200 dark:border-amoled-border bg-white dark:bg-slate-900 cursor-pointer"><input type="checkbox" id="input-alpn-h2"  style="accent-color:#16a34a"><span class="text-[11px] font-mono font-bold text-gray-700 dark:text-zinc-300">h2</span></label><label class="flex items-center gap-2 px-3 py-2 rounded-lg border border-gray-200 dark:border-amoled-border bg-white dark:bg-slate-900 cursor-pointer"><input type="checkbox" id="input-alpn-http11"  style="accent-color:#16a34a"><span class="text-[11px] font-mono font-bold text-gray-700 dark:text-zinc-300">http/1.1</span></label>
									</div>
								</div>
							</div>
							<div class="p-4 bg-gray-50/70 dark:bg-amoled-input/30 border border-gray-200/70 dark:border-amoled-border rounded-xl space-y-3">
								<label class="flex items-center justify-between gap-3 cursor-pointer select-none">
									<span class="text-xs font-black text-gray-700 dark:text-zinc-200 flex items-center gap-1.5"><span class="w-2 h-2 rounded-full bg-fuchsia-500"></span>ECH</span>
									<span class="relative inline-flex items-center">
										<input type="checkbox" id="input-ech-toggle" onchange="toggleEchBox(this.checked)" class="sr-only peer">
										<span class="w-9 h-5 bg-gray-200 rounded-full peer dark:bg-zinc-700 peer-checked:bg-fuchsia-600 transition-colors"></span>
										<span class="absolute top-[2px] right-[2px] w-4 h-4 bg-white rounded-full transition-transform peer-checked:-translate-x-4"></span>
									</span>
								</label>
								<div id="ech-box" class="hidden space-y-3">
								<div>
									<label class="block text-[11px] font-bold text-gray-500 dark:text-zinc-400 mb-1">ECH config list (فرمت داینامیک: دامنه+DoH)</label>
									<input type="text" id="input-ech-config" dir="ltr" spellcheck="false" placeholder="cloudflare-ech.com+https://dns.alidns.com/dns-query" class="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/50 text-xs font-mono font-semibold text-gray-800 dark:text-zinc-100 shadow-sm">
									<p class="mt-1 text-[10px] font-medium text-gray-500 dark:text-zinc-400">پشت کلودفلر فقط حالت داینامیک جواب می‌ده (کلید محلی با دست‌دهی کلودفلر جور درنمیاد).</p>
								</div>
								<select onchange="if(this.value) document.getElementById('input-ech-config').value=this.value" class="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/50 text-xs font-semibold text-gray-800 dark:text-zinc-100 shadow-sm cursor-pointer">
									<option value="">Preset combination…</option>
									<option value="cloudflare-ech.com+https://dns.alidns.com/dns-query">AliDNS · dns.alidns.com (پیشنهادی)</option>
									<option value="cloudflare-ech.com+https://8.8.8.8/dns-query">Google DoH · 8.8.8.8</option>
									<option value="cloudflare-ech.com+https://1.1.1.1/dns-query">Cloudflare DoH · 1.1.1.1</option>
									<option value="cloudflare-ech.com+https://doh.pub/dns-query">DNSPod · doh.pub</option>
								</select>
							</div>
							</div>
							<div class="p-4 bg-gray-50/70 dark:bg-amoled-input/30 border border-gray-200/70 dark:border-amoled-border rounded-xl space-y-3">
								<label class="text-xs font-black text-gray-700 dark:text-zinc-200 flex items-center gap-1.5"><span class="w-2 h-2 rounded-full bg-amber-500"></span>اعتبارسنجی گواهی سرور (اختیاری)</label>
								<div>
									<label class="flex items-center justify-between mb-1">
										<span class="block text-[11px] font-bold text-gray-500 dark:text-zinc-400"><bdi dir="ltr">Pinned Peer Cert SHA-256</bdi> <span>(هش ۶۴ رقمی hex؛ چندتا با کاما؛ فرمت AA:BB:… هم قبوله)</span></span>
										<span class="inline-flex items-center gap-1.5 shrink-0"><input type="checkbox" id="input-pin-sha256-on" checked class="w-3.5 h-3.5 rounded accent-blue-600"><span class="text-[10px] font-bold text-gray-500 dark:text-zinc-400">فعال</span></span>
									</label>
									<div class="flex items-center gap-1.5">
										<input type="text" id="input-pin-sha256" dir="ltr" spellcheck="false" class="flex-1 min-w-0 px-3 py-2 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/50 text-xs font-mono font-semibold text-gray-800 dark:text-zinc-100 shadow-sm">
										<button type="button" id="btn-pin-sha256-random" title="پر کردن تصادفی" class="shrink-0 px-2.5 py-2 bg-blue-50 dark:bg-blue-500/10 border border-blue-200 dark:border-blue-500/30 rounded-lg text-blue-600 dark:text-blue-400 hover:bg-blue-100 dark:hover:bg-blue-500/20 text-xs font-black">🎲</button>
									</div>
								</div>
								<div>
									<label class="block text-[11px] font-bold text-gray-500 dark:text-zinc-400 mb-1">Verify Peer Cert By Name</label>
									<input type="text" id="input-verify-name" dir="ltr" spellcheck="false" placeholder="example.com" class="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/50 text-xs font-mono font-semibold text-gray-800 dark:text-zinc-100 shadow-sm">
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
										<button type="button" onclick="alisSiteIp()" class="px-2.5 py-1 bg-transparent border-2 border-sky-500 text-sky-600 dark:text-sky-500 hover:bg-sky-50 dark:hover:bg-sky-900/20 rounded-md text-[11px] font-bold transition flex items-center gap-1 shadow-sm">
											<svg class="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 3l1.9 5.6 5.6 1.9-5.6 1.9L12 18l-1.9-5.6-5.6-1.9 5.6-1.9z"></path></svg>
											<span>آیپی سایت</span>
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
										<input type="checkbox" id="input-auto-rotate-ip-toggle" class="sr-only peer">
										<div class="w-9 h-5 bg-gray-300 peer-focus:outline-none rounded-full peer dark:bg-zinc-700 peer-checked:bg-emerald-600 transition-colors after:content-[''] after:absolute after:top-[2px] after:right-[2px] after:bg-white after:rounded-full after:h-4 after:w-4 after:transition-transform peer-checked:after:-translate-x-[16px]"></div>
									</label>
								</div>
							</div>
							
							<div class="bg-gradient-to-b from-blue-50/50 to-indigo-50/20 dark:from-amoled-input/50 dark:to-amoled-bg/50 border border-blue-200/70 dark:border-amoled-border rounded-2xl overflow-hidden shadow-sm">
								<div class="flex items-center justify-between p-4 cursor-pointer" onclick="document.getElementById('input-frag-toggle').click()">
									<div class="flex items-center gap-2.5">
										<div class="w-8 h-8 rounded-xl bg-blue-500/10 dark:bg-blue-500/20 border border-blue-500/30 flex items-center justify-center text-blue-600 dark:text-blue-400 font-bold shadow-sm">
											<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 3l1.9 5.6 5.6 1.9-5.6 1.9L12 18l-1.9-5.6-5.6-1.9 5.6-1.9z"></path></svg>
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
									<button type="button" onclick="fillPatternihaValues()" class="w-full py-2 bg-transparent border-2 border-purple-500 text-purple-600 dark:text-purple-500 hover:bg-purple-50 dark:hover:bg-purple-900/20 rounded-lg text-xs font-bold transition flex items-center justify-center gap-1.5 mt-1 shadow-sm">
										<svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 3l1.9 5.6 5.6 1.9-5.6 1.9L12 18l-1.9-5.6-5.6-1.9 5.6-1.9z"></path></svg>
										<span>پر کردن خودکار مقادیر بهینه ساز Patterniha</span>
									</button>
								</div>
							</div>
							
						</div>
						
						<div id="tab-proxy-settings" class="user-tab-panel hidden space-y-4">

						<div class="p-4 bg-sky-50/50 dark:bg-sky-950/20 border border-sky-200/60 dark:border-sky-900/40 rounded-xl flex flex-col gap-3 shadow-sm">
							<div class="flex items-center justify-between">
								<div class="flex items-center gap-2">
									<svg class="w-4 h-4 text-sky-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 3l1.9 5.6 5.6 1.9-5.6 1.9L12 18l-1.9-5.6-5.6-1.9 5.6-1.9z"></path></svg>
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
								<svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 3l1.9 5.6 5.6 1.9-5.6 1.9L12 18l-1.9-5.6-5.6-1.9 5.6-1.9z"></path></svg>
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
								</div>
							</div>
							
						<div class="p-4 bg-gray-50/70 dark:bg-amoled-input/30 border border-gray-200/70 dark:border-amoled-border rounded-xl space-y-3">
							<label class="text-xs font-black text-gray-700 dark:text-zinc-200 flex items-center gap-1.5"><span class="w-2 h-2 rounded-full bg-cyan-500"></span>Sing-box: DNS و مسیریابی</label>
							<p class="text-[10px] font-medium text-gray-500 dark:text-zinc-400">فقط روی خروجی Sing-box اثر داره؛ لینک‌های v2ray/Xray چنین تنظیماتی ندارن. فیلتر محتوا (تب Basics) همچنان DNS خودش رو جایگزین می‌کنه.</p>
							<div>
								<label class="block text-[11px] font-bold text-gray-500 dark:text-zinc-400 mb-1">DNS سرور داخل تونل</label>
								<select id="input-dns-server" onchange="alisDnsChanged()" class="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/50 text-xs font-semibold text-gray-800 dark:text-zinc-100 shadow-sm cursor-pointer">
									<option value="">پیش‌فرض (Google 8.8.8.8)</option><option value="google">Google DoH</option><option value="cloudflare">Cloudflare DoH</option><option value="quad9">Quad9 DoH</option><option value="adguard">AdGuard DoH (بلاک تبلیغ)</option><option value="custom">سفارشی…</option>
								</select>
								<input type="text" id="input-dns-custom" dir="ltr" spellcheck="false" placeholder="https://dns.example/dns-query یا 9.9.9.11" class="hidden mt-2 w-full px-3 py-2 bg-white dark:bg-slate-900 border border-gray-200 dark:border-amoled-border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/50 text-xs font-semibold text-gray-800 dark:text-zinc-100 shadow-sm font-mono">
							</div>
							<label class="flex items-center justify-between gap-3 p-2.5 rounded-lg border border-gray-200 dark:border-amoled-border bg-white dark:bg-slate-900 cursor-pointer">
								<span class="text-[11px] font-bold text-gray-700 dark:text-zinc-300">Bypass IR: سایت‌های .ir مستقیم و بدون پروکسی</span>
								<span class="relative inline-flex items-center"><input type="checkbox" id="input-bypass-ir" class="sr-only peer"><span class="w-8 h-4 bg-gray-200 rounded-full peer dark:bg-zinc-700 peer-checked:bg-cyan-500 transition-colors"></span><span class="absolute top-[2px] right-[2px] w-3 h-3 bg-white rounded-full transition-transform peer-checked:-translate-x-4"></span></span>
							</label>
<label class="flex items-center justify-between gap-3 p-2.5 rounded-lg border border-gray-200 dark:border-amoled-border bg-white dark:bg-slate-900 cursor-pointer">
								<span class="text-[11px] font-bold text-gray-700 dark:text-zinc-300">QUIC (UDP 443): خاموش = مسدود</span>
								<span class="relative inline-flex items-center"><input type="checkbox" id="input-allow-quic" class="sr-only peer"><span class="w-8 h-4 bg-gray-200 rounded-full peer dark:bg-zinc-700 peer-checked:bg-cyan-500 transition-colors"></span><span class="absolute top-[2px] right-[2px] w-3 h-3 bg-white rounded-full transition-transform peer-checked:-translate-x-4"></span></span>
							</label>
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
				<div class="pt-4 flex gap-3">
					<button type="button" onclick="toggleSettingsModal(false)" class="flex-1 py-2 bg-transparent border-2 border-red-700 text-red-700 hover:bg-red-900/20 hover:text-red-800 dark:border-red-700 dark:text-red-500 dark:hover:bg-red-900/40 dark:hover:text-red-400 font-bold rounded-md text-sm transition shadow-sm">انصراف</button>
					<button type="button" onclick="saveSettings()" id="save-settings-btn" class="flex-1 py-2 bg-transparent border-2 border-green-600 text-green-700 hover:bg-green-900/20 hover:text-green-800 dark:border-green-500 dark:text-green-500 dark:hover:bg-green-900/40 dark:hover:text-green-400 font-medium rounded-md text-sm transition">ذخیره تنظیمات</button>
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
			if (typeof showToast === 'function') showToast('✦ تنظیمات فرگمنت ' + p.name + ' با موفقیت اعمال شد.', 'success');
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
		window.autoFillUsernameFromCountry = async function() {
	var el = document.getElementById('input-name');
	if (el) el.value = await alisSuggestName('inbound');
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
				const cb443 = document.querySelector('input[name="ports"][value="443"]');
				if (cb443) cb443.checked = true;
				const cb80 = document.querySelector('input[name="ports"][value="80"]');
				if (cb80) cb80.checked = false;
				const fpSelect = document.getElementById('fingerprint-select');
				if (fpSelect) fpSelect.value = 'chrome';
				const bpCheck = document.getElementById('input-block-porn');
				if (bpCheck) bpCheck.checked = false;
				const baCheck = document.getElementById('input-block-ads');
				if (baCheck) baCheck.checked = false;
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
		
		
		
		
		
		
		
		
		
		
		
		
		
		
		
		
		
		
		
		
		
		
		
		
		
		
		
		
		
		
		
		window.switchUserTab = function(tabId) {
			const tabs = [
				{ id: 'tab-user-info', btn: 'tab-btn-user-info' },
				{ id: 'tab-stream', btn: 'tab-btn-stream' },
				{ id: 'tab-security', btn: 'tab-btn-security' },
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
			
			const cb443 = document.querySelector('input[name="ports"][value="443"]');
			if (cb443) cb443.checked = true;
			const cb80 = document.querySelector('input[name="ports"][value="80"]');
			if (cb80) cb80.checked = false;
			const fpSelect = document.getElementById('fingerprint-select');
			if (fpSelect) fpSelect.value = 'chrome';
			const fragToggle = document.getElementById('input-frag-toggle');
			if (fragToggle) fragToggle.checked = false;
			window.toggleFragInputs(false);
			const blockAdsToggle = document.getElementById('input-block-ads');
			if (blockAdsToggle) blockAdsToggle.checked = false;
			const enableDirectToggleReset = document.getElementById('input-enable-direct');
			if (enableDirectToggleReset) enableDirectToggleReset.checked = true;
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
			alisResetInboundExtra();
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
	const hasFrag = Boolean(user.frag_len && user.frag_len !== "" && user.frag_int && user.frag_int !== "");
	const fragToggle = document.getElementById('input-frag-toggle');
	if (fragToggle) fragToggle.checked = hasFrag;
	document.getElementById('input-frag-len').value = hasFrag ? user.frag_len : '200-3000';
	document.getElementById('input-frag-int').value = hasFrag ? user.frag_int : '1-2';
	window.toggleFragInputs(hasFrag);
	const hasAdvancedSettings = Boolean(user.advanced_frag || user.cipher_suites || user.tls_mask);
	const advancedToggle = document.getElementById('input-advanced-settings-toggle');
	if (advancedToggle) advancedToggle.checked = hasAdvancedSettings;
	document.getElementById('input-advanced-frag').value = user.advanced_frag || '';
	document.getElementById('input-cipher-suites').value = user.cipher_suites || '';
	document.getElementById('input-tls-mask').value = user.tls_mask || '';
	alisFillInboundExtra(user);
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
	const proxyOn = !!(user.user_socks5 || user.user_proxy_iata);
	if (userProxyToggle) userProxyToggle.checked = proxyOn;
	window.toggleUserProxyMode(proxyOn);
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
	}
	if (typeof window.renderProxyFieldsUI === 'function') window.renderProxyFieldsUI();
	toggleModal(true);
}
/* ===================== اینباند / کاربر ===================== */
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
	if (ct.indexOf('vless') !== -1 || (ct.indexOf('trojan') === -1 && ct.indexOf('shadowsocks') === -1)) chips += alisChip('VLESS', 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-300');
	if (ct.indexOf('shadowsocks') !== -1) chips += alisChip('Shadowsocks', 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300');
	if (ct.indexOf('trojan') !== -1) chips += alisChip('Trojan', 'bg-purple-100 text-purple-700 dark:bg-purple-900/30 dark:text-purple-300');
	chips += alisChip('fp: ' + alisEsc(ib.fingerprint || 'unsafe'), 'bg-gray-100 text-gray-700 dark:bg-zinc-800 dark:text-zinc-300');
	if (ib.advanced_frag) chips += alisChip('fm', 'bg-purple-100 text-purple-700 dark:bg-purple-900/30 dark:text-purple-300');
	else if (ib.frag_len && ib.frag_int) chips += alisChip('Frag ' + alisEsc(ib.frag_len) + ' / ' + alisEsc(ib.frag_int), 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300');
	if (ib.cipher_suites) chips += alisChip('CS', 'bg-gray-100 text-gray-700 dark:bg-zinc-800 dark:text-zinc-300');
	if (ib.tls_mask) chips += alisChip('Mask: ' + alisEsc(ib.tls_mask), 'bg-gray-100 text-gray-700 dark:bg-zinc-800 dark:text-zinc-300');
	if (ib.ech_config) chips += alisChip('ECH', 'bg-fuchsia-100 text-fuchsia-700 dark:bg-fuchsia-900/30 dark:text-fuchsia-300');
	if (ib.ws_path) chips += alisChip((ib.network === 'xhttp' ? 'XHTTP ' + alisEsc(ib.xh_mode || 'packet-up') + ' ' : 'WS ') + alisEsc(ib.ws_path), 'bg-gray-100 text-gray-700 dark:bg-zinc-800 dark:text-zinc-300');
	if (ib.alpn) chips += alisChip('ALPN ' + alisEsc(ib.alpn), 'bg-gray-100 text-gray-700 dark:bg-zinc-800 dark:text-zinc-300');
	if (ib.exclude_sub === 1) chips += alisChip('مخفی از ساب', 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300');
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
		(u.note ? '<div class="text-[10px] text-gray-500 dark:text-zinc-400 truncate">' + alisEsc(u.note) + '</div>' : '') + (u.group_name ? '<div class="text-[10px] font-bold text-purple-600 dark:text-purple-400 truncate">👥 ' + alisEsc(u.group_name) + (u.hwid_limit > 0 ? ' · 📱 ' + (u.hwid_count || 0) + '/' + u.hwid_limit : '') + '</div>' : (u.hwid_limit > 0 ? '<div class="text-[10px] font-bold text-purple-600 dark:text-purple-400">📱 ' + (u.hwid_count || 0) + '/' + u.hwid_limit + '</div>' : '')) + '</div></div>' +
		'<div class="flex items-center gap-1.5 flex-shrink-0">' + (u.online_count > 0 ? alisChip('● ' + u.online_count, 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300') : '') + alisChip(st.label, st.cls) + '</div></div>' +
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
		'<button type="button" onclick="cloneUser(\\'' + enc + '\\')" title="کپی کاربر" class="' + neutral + '">📄</button>' +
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
	if (q) rows = rows.filter(function(r) { return String(r.u.username).toLowerCase().indexOf(q) !== -1 || String(r.u.uuid || '').toLowerCase().indexOf(q) !== -1 || String(r.u.note || '').toLowerCase().indexOf(q) !== -1 || String(r.u.group_name || '').toLowerCase().indexOf(q) !== -1; });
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
	['connection_type', 'port', 'ips', 'fingerprint', 'frag_len', 'frag_int', 'advanced_frag', 'cipher_suites', 'tls_mask', 'ech_config', 'block_porn', 'block_ads', 'user_ipv6_enabled', 'enable_direct', 'user_socks5', 'user_proxy_iata', 'auto_rotate_ip', 'rotate_time', 'ip_operator', 'ip_count', 'ws_host', 'sni', 'address', 'alpn', 'pin_sha256', 'verify_name', 'sockopt', 'dns_server', 'bypass_ir', 'allow_quic', 'exclude_sub', 'sort_order'].forEach(function(k) { body[k] = ib[k]; });
	body.name = Array.from(ib.name + ' (copy)').slice(0, 60).join('');
	body.ws_path = ib.ws_path ? '/' + window.alisRandHex(4) : '';
	if (await alisApi('/api/inbounds', 'POST', body)) {
		alisToast('✅ اینباند کپی شد.');
		await loadUsers(true);
	}
}
async function saveInbound(event) {
	event.preventDefault();
	var idleLabel = isEditMode ? 'ذخیره تغییرات' : 'ایجاد اینباند';
	updateSubmitBtnState(isEditMode ? 'در حال ذخیره تغییرات...' : 'در حال ایجاد...', true);
	var gv = function(id) { var el = document.getElementById(id); return el ? String(el.value || '').trim() : ''; };
	var gc = function(id) { var el = document.getElementById(id); return !!(el && el.checked); };
	var host = window.location.hostname;
	var name = gv('input-name');
	if (!name || Array.from(name).length > 60) {
		alert('⚠️ نام اینباند باید بین ۱ تا ۶۰ کاراکتر باشد!');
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
	var isFragEnabled = gc('input-frag-toggle');
	var frag_len = isFragEnabled ? (gv('input-frag-len') || '200-3000') : '';
	var frag_int = isFragEnabled ? (gv('input-frag-int') || '1-2') : '';
	var userProxyMode = gc('user-proxy-mode-toggle');
	var userSocks5 = null;
	if (userProxyMode && window.proxyFieldsData && window.proxyFieldsData.length > 0) {
		var cleanProxies = window.proxyFieldsData.map(function(p) { return p ? p.trim() : ''; }).filter(function(p) { return p !== ''; });
		if (cleanProxies.length === 1) userSocks5 = cleanProxies[0];
		else if (cleanProxies.length > 1) userSocks5 = JSON.stringify(cleanProxies);
	}
	var isAdv = gc('input-advanced-settings-toggle');
	var adv = function(id) { return isAdv ? gv(id) : ''; };
	var sel = gv('input-protocol') || 'vless';
	var protocols = sel === 'both' ? ['vless', 'trojan'] : [sel];
	var alpnList = [];
	if (gc('input-alpn-h3')) alpnList.push('h3');
	if (gc('input-alpn-h2')) alpnList.push('h2');
	if (gc('input-alpn-http11')) alpnList.push('http/1.1');
	var sock = gc('input-sockopt-toggle') ? { tfo: gc('input-sockopt-tfo') ? 1 : 0, mptcp: gc('input-sockopt-mptcp') ? 1 : 0, mark: parseInt(gv('input-sockopt-mark'), 10) || 0 } : null;
	var iataOn = userProxyMode && gc('input-user-iata-toggle');
	var body = {
		name: name, tls: tls, port: port, ips: document.getElementById('input-ips').value, fingerprint: gv('fingerprint-select') || 'chrome',
		block_porn: gc('input-block-porn') ? 1 : 0, block_ads: gc('input-block-ads') ? 1 : 0,
		enable_direct: document.getElementById('input-enable-direct') ? (gc('input-enable-direct') ? 1 : 0) : 1,
		frag_len: frag_len, frag_int: frag_int,
		user_proxy_iata: iataOn ? (gv('input-user-proxy-iata').toUpperCase() || window.userProxyIata || null) : null,
		user_ipv6_enabled: gc('input-user-ipv6-toggle') ? 1 : 0,
		user_socks5: userSocks5 || null,
		auto_rotate_ip: parseInt(document.getElementById('hidden-auto-rotate').value) || 0,
		rotate_time: parseInt(document.getElementById('hidden-rotate-time').value) || 0,
		ip_operator: document.getElementById('hidden-ip-operator').value || 'all',
		ip_count: parseInt(document.getElementById('hidden-ip-count').value) || 20,
		advanced_frag: adv('input-advanced-frag') || null, cipher_suites: adv('input-cipher-suites') || null, tls_mask: adv('input-tls-mask') || null,
		ech_config: (gc('input-ech-toggle') ? gv('input-ech-config') : '') || null, protocols: protocols,
		ws_host: gv('input-ws-host') || host, ws_path: gc('input-ws-path-toggle') ? (gv('input-ws-path') || ('/' + window.alisRandHex(4))) : '',
		sni: gv('input-sni') || host, address: gv('input-address') || host, alpn: alpnList.join(','),
		pin_sha256: (document.getElementById('input-pin-sha256-on') && !gc('input-pin-sha256-on')) ? '' : gv('input-pin-sha256'), verify_name: gv('input-verify-name'), sockopt: sock,
		sort_order: parseInt(gv('input-sort-order'), 10) || 0, exclude_sub: gc('input-exclude-sub') ? 1 : 0,
		dns_server: alisReadDns() || null, bypass_ir: gc('input-bypass-ir') ? 1 : 0,
		allow_quic: gc('input-allow-quic') ? 1 : 0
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
(function () {
	var pinBtn = document.getElementById('btn-pin-sha256-random');
	var pinInput = document.getElementById('input-pin-sha256');
	var pinToggle = document.getElementById('input-pin-sha256-on');
	if (pinBtn) pinBtn.addEventListener('click', function () {
		if (pinInput) pinInput.value = window.alisRandHex(32);
		if (pinToggle) pinToggle.checked = true;
	});
	var syncPinEnabled = function () { if (pinInput) pinInput.disabled = pinToggle ? !pinToggle.checked : false; };
	if (pinToggle) pinToggle.addEventListener('change', syncPinEnabled);
	syncPinEnabled();
})();
window.alisFillOne = function(which) {
	var map = { uuid: 'um-uuid', path: 'um-path', pass: 'um-password', subid: 'um-subid' };
	var el = document.getElementById(map[which] || 'um-password');
	if (!el) return;
	el.value = which === 'uuid' ? window.alisGenUuid() : (which === 'path' ? window.alisRandHex(8) : (which === 'subid' ? window.alisRandHex(8) : window.alisRandPass(14)));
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
async function openUserCreate(src) {
	alisEditingUser = '';
	var $ = function(id) { return document.getElementById(id); };
	$('um-title').innerText = src ? 'کپی کاربر' : 'کاربر جدید';
	$('um-submit').innerText = 'ایجاد کاربر';
	$('um-username').disabled = false;
	alisFillUserForm(src || null);
	$('um-username').value = await alisSuggestName('user');
	window.alisFillOne('pass'); window.alisFillOne('uuid'); window.alisFillOne('path'); window.alisFillOne('subid');
	var w = $('um-warn'); if (w) w.classList.add('hidden');
	var tools = $('um-edit-tools'); if (tools) tools.classList.add('hidden');
	var cb = $('um-clone-btn'); if (cb) cb.classList.add('hidden');
	setModalState('user-edit-modal', true);
}
function editUserModal(encodedUsername) {
	var username = decodeURIComponent(encodedUsername);
	var u = (window.allUsers || []).find(function(x) { return x.username === username; });
	if (!u) { alert('کاربر یافت نشد!'); return; }
	alisEditingUser = username;
	var $ = function(id) { return document.getElementById(id); };
	$('um-title').innerText = 'ویرایش کاربر: ' + username;
	$('um-submit').innerText = 'ذخیره تغییرات';
	alisFillUserForm(u);
	$('um-username').value = username;
	$('um-password').value = u.password || u.uuid || '';
	$('um-uuid').value = u.uuid || '';
	$('um-path').value = u.path_key || (u.uuid ? String(u.uuid).split('-')[4] : '');
	$('um-subid').value = u.sub_token || '';
	var w = $('um-warn'); if (w) w.classList.remove('hidden');
	var tools = $('um-edit-tools'); if (tools) tools.classList.remove('hidden');
	var cb = $('um-clone-btn'); if (cb) cb.classList.remove('hidden');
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
	if (!username || Array.from(username).length > 64 || /[\\u0000-\\u001f\\u007f\\/\\\\?#%]/.test(username)) { alert('⚠️ نام کاربری خالی یا بیشتر از ۶۴ کاراکتر یا شامل / \\\\ ? # % است (شکلک و فارسی مجازه)!'); return; }
	var num = function(id) { var v = (document.getElementById(id).value || '').trim(); if (v === '') return null; var n = parseFloat(v); return n < 0 ? NaN : n; };
	var limit = num('um-limit'), expiry = num('um-expiry'), reqLimit = num('um-req-limit'), ipLimit = num('um-ip-limit'), maxInb = num('um-max-inb'), hwid = num('um-hwid');
	if ([limit, expiry, reqLimit, ipLimit, maxInb, hwid].some(function(x) { return x !== null && isNaN(x); })) { alert('⚠️ مقدارهای عددی نمی‌تونن منفی باشن!'); return; }
	var autoOn = document.getElementById('um-auto-reset-toggle').checked;
	var arVol = autoOn ? (parseInt(document.getElementById('um-auto-reset-vol').value) || 0) : 0;
	var arReq = autoOn ? (parseInt(document.getElementById('um-auto-reset-req').value) || 0) : 0;
	if (autoOn && arVol <= 0 && arReq <= 0) { alert('⚠️ وقتی تمدید خودکار روشنه باید حداقل یکی از دو فیلد پر بشه!'); return; }
	var all = document.getElementById('um-inb-all').checked;
	var ids = Array.from(document.querySelectorAll('input[name="um-inb"]:checked')).map(function(cb) { return parseInt(cb.value, 10); });
	var val = function(id) { return (document.getElementById(id).value || '').trim(); };
	var body = {
		username: username, password: val('um-password') || undefined, uuid: val('um-uuid') || undefined,
		path_key: val('um-path') || undefined, sub_token: val('um-subid') || undefined, note: val('um-note'),
		group_name: val('um-group'), host_override: val('um-host-override'), hwid_limit: hwid || 0, auto_renew: document.getElementById('um-auto-renew').checked ? 1 : 0,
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




async function alisCountryInfo() {
	if (window._globalActiveCountry === undefined || window._globalActiveCountry === null) {
		try {
			var r = await fetch('/api/proxy-ip');
			if (r.ok) {
				var d = await r.json();
				window._globalActiveCountry = d.country || '';
				window._globalActiveIata = d.iata || '';
			}
		} catch (e) {}
	}
	return window._globalActiveCountry || '';
}
// اینباند: مخفف دو حرفی کشور + شماره (nl1, nl2 ...)؛ کاربر: چهار حرف اول اسم انگلیسی کشور + شماره (neth1, neth2 ...)
async function alisSuggestName(kind) {
	var cc = String((await alisCountryInfo()) || '').toUpperCase().replace(/[^A-Z]/g, '');
	var prefix;
	if (kind === 'inbound') {
		prefix = cc.length === 2 ? cc.toLowerCase() : 'ib';
	} else {
		var nm = (cc.length === 2 && typeof getCountryDisplayNameEn === 'function') ? getCountryDisplayNameEn(cc) : '';
		prefix = String(nm || '').replace(/[^A-Za-z]/g, '').slice(0, 4).toLowerCase();
		if (!prefix || prefix.toUpperCase() === cc) prefix = cc ? cc.toLowerCase() : 'user';
	}
	var used = {};
	if (kind === 'inbound') (window.allInbounds || []).forEach(function(x) { used[String(x.name).toLowerCase()] = 1; });
	else (window.allUsers || []).forEach(function(x) { used[String(x.username).toLowerCase()] = 1; });
	for (var n = 1; n < 100000; n++) {
		if (!used[prefix + n]) return prefix + n;
	}
	return prefix + Date.now();
}
function alisRandomWsPath() {
	var el = document.getElementById('input-ws-path');
	if (el) el.value = '/' + window.alisRandHex(4);
}
function toggleSockoptBox(on) {
	var b = document.getElementById('sockopt-box');
	if (b) b.classList.toggle('hidden', !on);
}
function syncProtocolBoxes() {
	var sel = (document.getElementById('input-protocol') || {}).value || 'vless';
	var v = document.getElementById('input-proto-vless');
	var t = document.getElementById('input-proto-trojan');
	if (v) v.checked = sel === 'vless' || sel === 'both';
	if (t) t.checked = sel === 'trojan' || sel === 'both';
}
// مقدارهای پیش‌فرض بخش‌های جدید موقع ساخت اینباند (خالی‌ها با دامنه‌ی همین پنل پر می‌شن)
function alisResetInboundExtra() {
	var host = window.location.hostname;
	var $ = function(id) { return document.getElementById(id); };
	if ($('input-protocol')) $('input-protocol').value = 'vless';
	syncProtocolBoxes();
	if ($('input-address')) $('input-address').value = host;
	if ($('input-ws-host')) $('input-ws-host').value = host;
	if ($('input-sni')) $('input-sni').value = host;
	alisRandomWsPath();
	var wt = $('input-ws-path-toggle'); if (wt) wt.checked = true; toggleWsPath(true);
	var et = $('input-ech-toggle'); if (et) et.checked = false; toggleEchBox(false);
	if ($('input-dns-server')) $('input-dns-server').value = ''; if ($('input-dns-custom')) $('input-dns-custom').value = ''; alisDnsChanged();
	if ($('input-bypass-ir')) $('input-bypass-ir').checked = false;
	if ($('input-allow-quic')) $('input-allow-quic').checked = false;
	['input-alpn-h3', 'input-alpn-h2', 'input-alpn-http11', 'input-sockopt-toggle', 'input-sockopt-tfo', 'input-sockopt-mptcp', 'input-exclude-sub'].forEach(function(id) { if ($(id)) $(id).checked = false; });
	if ($('input-sockopt-mark')) $('input-sockopt-mark').value = '0';
	toggleSockoptBox(false);
	['input-pin-sha256', 'input-verify-name', 'input-ech-config'].forEach(function(id) { if ($(id)) $(id).value = ''; });
	var maxSort = 0;
	(window.allInbounds || []).forEach(function(i) { if ((i.sort_order || 0) > maxSort) maxSort = i.sort_order || 0; });
	if ($('input-sort-order')) $('input-sort-order').value = maxSort + 1;
	if ($('input-user-ipv6-toggle')) $('input-user-ipv6-toggle').checked = true;
	if ($('input-ips')) $('input-ips').value = '';
	if ($('input-auto-rotate-ip-toggle')) $('input-auto-rotate-ip-toggle').checked = false;
	if (typeof window.toggleAutoRotateIpInputs === 'function') window.toggleAutoRotateIpInputs(false);
}
function alisFillInboundExtra(ib) {
	var host = window.location.hostname;
	var $ = function(id) { return document.getElementById(id); };
	var ct = String(ib.connection_type || 'vless');
	var hasT = ct.indexOf('trojan') !== -1, hasV = ct.indexOf('vless') !== -1;
	if ($('input-protocol')) $('input-protocol').value = ct.indexOf('shadowsocks') !== -1 ? 'shadowsocks' : (hasT && hasV) ? 'both' : (hasT ? 'trojan' : 'vless');
	syncProtocolBoxes();
	if ($('input-address')) $('input-address').value = ib.address || host;
	if ($('input-ws-host')) $('input-ws-host').value = ib.ws_host || host;
	if ($('input-ws-path')) $('input-ws-path').value = ib.ws_path || '';
	if ($('input-sni')) $('input-sni').value = ib.sni || host;
	var al = String(ib.alpn || '').split(',');
	if ($('input-alpn-h3')) $('input-alpn-h3').checked = al.indexOf('h3') !== -1;
	if ($('input-alpn-h2')) $('input-alpn-h2').checked = al.indexOf('h2') !== -1;
	if ($('input-alpn-http11')) $('input-alpn-http11').checked = al.indexOf('http/1.1') !== -1;
	var so = null;
	try { so = ib.sockopt ? JSON.parse(ib.sockopt) : null; } catch (e) {}
	if ($('input-sockopt-toggle')) $('input-sockopt-toggle').checked = !!so;
	if ($('input-sockopt-tfo')) $('input-sockopt-tfo').checked = !!(so && so.tfo);
	if ($('input-sockopt-mptcp')) $('input-sockopt-mptcp').checked = !!(so && so.mptcp);
	if ($('input-sockopt-mark')) $('input-sockopt-mark').value = so && so.mark ? so.mark : 0;
	toggleSockoptBox(!!so);
	if ($('input-pin-sha256')) $('input-pin-sha256').value = ib.pin_sha256 || '';
	if ($('input-pin-sha256-on')) $('input-pin-sha256-on').checked = (ib.pin_sha256 !== undefined) ? !!ib.pin_sha256 : true;
	if ($('input-verify-name')) $('input-verify-name').value = ib.verify_name || '';
	if ($('input-ech-config')) $('input-ech-config').value = ib.ech_config || '';
	if ($('input-sort-order')) $('input-sort-order').value = ib.sort_order || 0;
	if ($('input-exclude-sub')) $('input-exclude-sub').checked = ib.exclude_sub === 1;
	var wt = $('input-ws-path-toggle'); if (wt) wt.checked = !!ib.ws_path; toggleWsPath(!!ib.ws_path);
	var et = $('input-ech-toggle'); if (et) et.checked = !!ib.ech_config; toggleEchBox(!!ib.ech_config);
	alisSetDns(ib.dns_server); if ($('input-bypass-ir')) $('input-bypass-ir').checked = ib.bypass_ir === 1;
	if ($('input-allow-quic')) $('input-allow-quic').checked = ib.allow_quic === 1;
}
// دکمه‌ی «آیپی سایت»: دامنه‌ی همون سایتی که الان باهاش پنل باز شده می‌ره توی باکس آیپی تمیز
function alisSiteIp() {
	var el = document.getElementById('input-ips');
	if (el) el.value = window.location.hostname;
}
function alisApplyResetMode(mode) {
	var map = { never: 0, daily: 1, weekly: 7, monthly: 30 };
	var tog = document.getElementById('um-auto-reset-toggle');
	var vol = document.getElementById('um-auto-reset-vol');
	if (mode === 'custom') {
		if (tog) tog.checked = true;
		window.toggleAutoResetInputs(true);
		return;
	}
	if (tog) tog.checked = map[mode] > 0;
	if (vol) vol.value = map[mode] > 0 ? map[mode] : '';
	window.toggleAutoResetInputs(map[mode] > 0);
}
function alisFillUserForm(u) {
	var $ = function(id) { return document.getElementById(id); };
	var set = function(id, v) { var el = $(id); if (el) el.value = (v === null || v === undefined) ? '' : v; };
	set('um-username', ''); set('um-note', u ? u.note : ''); set('um-group', u ? u.group_name : ''); set('um-host-override', u ? u.host_override : '');
	set('um-limit', u ? u.limit_gb : ''); set('um-expiry', u ? u.expiry_days : ''); set('um-req-limit', u ? u.limit_req : '');
	set('um-ip-limit', u ? ((u.ip_limit !== undefined && u.ip_limit !== null) ? u.ip_limit : u.max_connections) : '');
	set('um-hwid', u && u.hwid_limit ? u.hwid_limit : '');
	$('um-start-first').checked = !!(u && u.start_on_first_connect === 1);
	$('um-auto-renew').checked = !!(u && u.auto_renew === 1);
	var volDays = u ? (u.auto_reset_vol_days || 0) : 0, reqDays = u ? (u.auto_reset_req_days || 0) : 0;
	var hasAuto = volDays > 0 || reqDays > 0;
	$('um-auto-reset-toggle').checked = hasAuto;
	set('um-auto-reset-vol', volDays > 0 ? volDays : ''); set('um-auto-reset-req', reqDays > 0 ? reqDays : '');
	window.toggleAutoResetInputs(hasAuto);
	var rm = 'never';
	if (hasAuto) rm = (reqDays > 0 || [1, 7, 30].indexOf(volDays) === -1) ? 'custom' : (volDays === 1 ? 'daily' : (volDays === 7 ? 'weekly' : 'monthly'));
	set('um-reset-mode', rm);
	var all = !u || u.inbound_mode === 'all';
	$('um-inb-all').checked = all;
	alisRenderInboundChecklist(u && !all ? (u.inbound_list || []) : []);
	toggleUserInboundMode(all);
	set('um-max-inb', u ? (u.max_inbounds || 0) : 0);
	$('um-active').checked = !u || u.is_active !== 0;
}
function cloneUser(encodedUsername) {
	var username = decodeURIComponent(encodedUsername);
	var u = (window.allUsers || []).find(function(x) { return x.username === username; });
	if (u) openUserCreate(u);
}
function cloneCurrentUser() {
	var u = (window.allUsers || []).find(function(x) { return x.username === alisEditingUser; });
	if (!u) return;
	closeUserModal();
	setTimeout(function() { openUserCreate(u); }, 200);
}















/* ---------- کارت اینباند ---------- */



/* ---------- لیست کاربران ---------- */




/* ---------- عملیات اینباند ---------- */





/* ---------- مودال کاربر ---------- */














/* ---------- بکاپ ---------- */




		
		async function handleCoreAction(actionType) {
			if (!await customConfirm('آیا از ری استارت پـنـل مطمئن هستید؟ کاربران شما لحظه ای قطع خواهند شد.')) return;
			const btn = document.querySelector('button[title="ری استارت پـنـل"]');
			if (btn) { btn.disabled = true; btn.classList.add('animate-pulse'); }
			try {
				const res = await fetch('/api/restart-core', { method: 'POST', headers: { 'Content-Type': 'application/json' } });
				const data = await res.json();
				if (res.ok && data.success) {
					alert('پـنـل ری استارت شد صفحه رفرش می شود.');
					window.location.href = window.location.pathname + '?t=' + Date.now();
				} else {
					alert('خطا در ری‌استارت پـنـل: ' + (data.error || 'ناشناخته'));
					if (btn) { btn.disabled = false; btn.classList.remove('animate-pulse'); }
				}
			} catch (err) {
				alert('خطا در ارتباط با سرور.');
				if (btn) { btn.disabled = false; btn.classList.remove('animate-pulse'); }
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

function setModalState(modalId, show) {
			const modal = document.getElementById(modalId);
			if (!modal) return;
			const card = modal.querySelector('div');
			if (show) {
				modal.scrollTop = 0;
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


window.deferredPwaPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
	e.preventDefault();
	window.deferredPwaPrompt = e;
});
window.addEventListener('appinstalled', () => {
	window.deferredPwaPrompt = null;
	showToast('✅ اپلیکیشن علیرضا با موفقیت روی دستگاه شما نصب شد!');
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


		function closeUsageWarning() { setModalState('usage-warning-modal', false); }
		function openUsageWarning() { setModalState('usage-warning-modal', true); }
		
		
		
		
		
	
		
		
		
		
		
		function copySubLink(encodedUsername) {
			const username = decodeURIComponent(encodedUsername);
			navigator.clipboard.writeText(getSubLink(username)).then(() => {
				alisToast('✅ لینک ساب متنی با موفقیت کپی شد!');
			}).catch(() => {
				alert('خطا در کپی کردن لینک ساب!');
			});
		}
		function copySingboxLink(encodedUsername) {
			const username = decodeURIComponent(encodedUsername);
			navigator.clipboard.writeText(getSingboxLink(username)).then(() => {
				alisToast('✅ لینک ساب Sing-box با موفقیت کپی شد!');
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
				alisToast('✅ لینک صفحه وضعیت با موفقیت کپی شد!');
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
		btn.innerHTML = '<svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 3l1.9 5.6 5.6 1.9-5.6 1.9L12 18l-1.9-5.6-5.6-1.9 5.6-1.9z"></path></svg><span>تست اتصال مستقیم</span>';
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
const CURRENT_VERSION = '4.6.3';

		
		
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
				localStorage.setItem('alis_refresh_rate', ms);
				window.startRefreshInterval(ms);
				showToast('نرخ رفرش پـنـل تغییر کرد');
			};
			const savedRate = localStorage.getItem('alis_refresh_rate');
			const initialRate = savedRate ? parseInt(savedRate, 10) : 10000;
			const selectEl = document.getElementById('refresh-rate-select');
			if (selectEl) {
				selectEl.value = String(initialRate);
			}
			window.startRefreshInterval(initialRate);
			const gfxToggleEl = document.getElementById('gfx-toggle');
			if (gfxToggleEl) gfxToggleEl.checked = localStorage.getItem('gfx-enabled') !== 'false';
			setInterval(() => {
			}, 300000);
			setInterval(() => {
			}, 60000);
			window.addEventListener('mousedown', (e) => {
				window._modalMouseDownTarget = e.target;
			});
			window.addEventListener('click', (e) => {
				if (window._modalMouseDownTarget && window._modalMouseDownTarget !== e.target) return;
				if (e.target.id === 'user-modal') toggleModal(false);
				if (e.target.id === 'user-edit-modal') closeUserModal();
				if (e.target.id === 'theme-modal') closeThemeModal();
				if (e.target.id === 'ip-selector-modal') toggleIpSelectorModal(false);
				if (e.target.id === 'settings-modal') toggleSettingsModal(false);
				if (e.target.id === 'qr-modal') toggleQrModal(false);
				if (e.target.id === 'usage-warning-modal') closeUsageWarning();
				if (e.target.id === 'custom-confirm-modal') {
					const cancelBtn = document.getElementById('custom-confirm-cancel');
					if (cancelBtn) cancelBtn.click();
				}
			});
		});

		
		
		


		
		
		
window.addEventListener('click', (e) => {
	if (window._modalMouseDownTarget && window._modalMouseDownTarget !== e.target) return;
});
	
function toggleWsPath(on) { var el = document.getElementById('input-ws-path'); if (el) { el.disabled = !on; el.classList.toggle('opacity-50', !on); } }
function toggleEchBox(on) { var b = document.getElementById('ech-box'); if (b) b.classList.toggle('hidden', !on); }
function alisDnsChanged() {
	var s = document.getElementById('input-dns-server'), c = document.getElementById('input-dns-custom');
	if (c) c.classList.toggle('hidden', !s || s.value !== 'custom');
}
function alisReadDns() {
	var s = (document.getElementById('input-dns-server') || {}).value || '';
	if (s === 'custom') return ((document.getElementById('input-dns-custom') || {}).value || '').trim();
	return s;
}
function alisSetDns(v) {
	var s = document.getElementById('input-dns-server'), c = document.getElementById('input-dns-custom');
	var presets = ['', 'google', 'cloudflare', 'quad9', 'adguard'];
	if (!s) return;
	if (!v || presets.indexOf(v) !== -1) { s.value = v || ''; if (c) c.value = ''; }
	else { s.value = 'custom'; if (c) c.value = v; }
	alisDnsChanged();
}
var ALIS_THEMES = ['obsidian', 'oled', 'slate', 'dusk', 'forest', 'violet'];
function alisSyncThemeUI() {
	var t = ''; var f = ''; var z = '';
	try { t = localStorage.getItem('alis_theme') || 'obsidian'; f = localStorage.getItem('alis_font') || 'vazir'; z = localStorage.getItem('alis_fs') || '16'; } catch (e) {}
	ALIS_THEMES.forEach(function(id) { var b = document.getElementById('theme-sw-' + id); if (b) b.style.borderColor = id === t ? '#6366f1' : 'transparent'; });
	var fe = document.getElementById('theme-font'); if (fe) fe.value = f;
	var fs = document.getElementById('theme-fs'); if (fs) fs.value = z;
	var fl = document.getElementById('theme-fs-label'); if (fl) fl.innerText = z + 'px';
}
function openThemeModal() { alisSyncThemeUI(); setModalState('theme-modal', true); }
function closeThemeModal() { setModalState('theme-modal', false); }
function alisSetTheme(t) {
	document.documentElement.setAttribute('data-theme', t);
	try { localStorage.setItem('alis_theme', t); } catch (e) {}
	alisSyncThemeUI();
}
function alisSetFont(f) {
	if (f === 'vazir') document.documentElement.removeAttribute('data-font'); else document.documentElement.setAttribute('data-font', f);
	try { localStorage.setItem('alis_font', f); } catch (e) {}
}
function alisSetFs(px) {
	document.documentElement.style.fontSize = px + 'px';
	try { localStorage.setItem('alis_fs', String(px)); } catch (e) {}
	var fl = document.getElementById('theme-fs-label'); if (fl) fl.innerText = px + 'px';
}
function alisResetTheme() {
	document.documentElement.removeAttribute('data-theme'); document.documentElement.removeAttribute('data-font'); document.documentElement.style.fontSize = '';
	try { localStorage.removeItem('alis_theme'); localStorage.removeItem('alis_font'); localStorage.removeItem('alis_fs'); } catch (e) {}
	alisSyncThemeUI();
}
</script>
<script>
(function () {
  function byId(i) { return document.getElementById(i); }
  function make(html) { var d = document.createElement('div'); d.innerHTML = html; return d.firstChild; }
  var css = document.createElement('style');
  css.textContent = [
    '.ax-ov,.ax-ov *,.ax-card,.ax-card *{box-sizing:border-box}',
    '.ax-ov{position:fixed;inset:0;z-index:9000;background:rgba(0,0,0,.7);display:flex;align-items:center;justify-content:center;padding:14px;direction:rtl}',
    '.ax-bx{background:#111827;color:#f3f4f6;border:1px solid #334155;border-radius:20px;width:100%;max-width:440px;max-height:85vh;overflow:auto;padding:16px;box-shadow:0 20px 60px rgba(0,0,0,.6)}',
    '.ax-card{border:1px solid #33415588;border-radius:14px;padding:12px;margin:10px 0;font-size:12px;font-weight:700}',
    '.ax-in{width:100%;background:#0f172a;color:#f3f4f6;border:1px solid #334155;border-radius:10px;padding:8px;margin-top:4px;font-family:monospace}',
    '.ax-row{display:flex;gap:8px;align-items:center;justify-content:space-between;margin:6px 0}',
    '.ax-grid{display:grid;grid-template-columns:1fr 1fr;gap:8px}',
    '.ax-btn{border:0;border-radius:12px;padding:10px 14px;font-weight:900;background:linear-gradient(135deg,#22c55e,#0ea5e9);color:#fff;cursor:pointer}',
    '.ax-ghost{border:1px solid #475569;background:transparent;color:inherit;border-radius:12px;padding:8px 12px;font-weight:700;cursor:pointer}',
    '.ax-opt{display:flex;justify-content:space-between;width:100%;text-align:right;border:1px solid #334155;background:#0f172a;color:#f3f4f6;border-radius:14px;padding:13px;margin:7px 0;font-weight:700;cursor:pointer}',
    '.ax-opt.on{border-color:#22c55e;background:#064e3b}',
    '.ax-fab{position:fixed;left:50%;bottom:calc(16px + env(safe-area-inset-bottom,0px));z-index:60;transform:translateX(-50%);touch-action:manipulation;cursor:pointer}',
    '.ax-sec{border-top:1px solid #33415588;margin-top:8px;padding-top:4px}'
  ].join('');
  document.head.appendChild(css);

  function overlay(inner) {
    var o = make('<div class="ax-ov"><div class="ax-bx">' + inner + '</div></div>');
    o.addEventListener('click', function (e) { if (e.target === o) o.remove(); });
    document.body.appendChild(o);
    return o;
  }

  /* ---- برگه‌ی انتخاب به‌جای select ---- */
  function picker(sel) {
    if (sel.disabled) return;
    var o = overlay('<div class="ax-row"><b>انتخاب کن</b><button type="button" class="ax-ghost" data-x>✕</button></div><input class="ax-in" placeholder="جستجو..." data-q><div data-l></div>');
    var q = o.querySelector('[data-q]'), l = o.querySelector('[data-l]');
    if (sel.options.length <= 8) q.style.display = 'none';
    function draw() {
      l.innerHTML = '';
      Array.prototype.forEach.call(sel.options, function (op) {
        if (op.disabled || op.text.toLowerCase().indexOf(q.value.toLowerCase()) === -1) return;
        var b = make('<button type="button" class="ax-opt"><span></span><span></span></button>');
        b.firstChild.textContent = op.text;
        if (op.value === sel.value) { b.className += ' on'; b.lastChild.textContent = '✓'; }
        b.onclick = function () {
          sel.value = op.value;
          sel.dispatchEvent(new Event('input', { bubbles: true }));
          sel.dispatchEvent(new Event('change', { bubbles: true }));
          o.remove();
        };
        l.appendChild(b);
      });
    }
    q.oninput = draw;
    o.querySelector('[data-x]').onclick = function () { o.remove(); };
    draw();
  }
  var tx = 0, ty = 0;
  function selOf(e) { return e.target && e.target.closest ? e.target.closest('select') : null; }
  document.addEventListener('touchstart', function (e) { tx = e.touches[0].clientX; ty = e.touches[0].clientY; }, { capture: true, passive: true });
  document.addEventListener('touchend', function (e) {
    var s = selOf(e), t = e.changedTouches[0];
    if (!s || Math.abs(t.clientX - tx) + Math.abs(t.clientY - ty) > 12) return;
    e.preventDefault(); picker(s);
  }, { capture: true, passive: false });
  document.addEventListener('mousedown', function (e) { var s = selOf(e); if (s) { e.preventDefault(); picker(s); } }, true);
  document.addEventListener('keydown', function (e) { var s = selOf(e); if (s && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); picker(s); } }, true);

  /* ---- Transmission + چرخش Path ---- */
  var SEC = {
    up: { title: 'تنظیمات آپلود (packet-up)', f: [['scMaxEachPostBytes', '200000-300000'], ['scMinPostsIntervalMs', '10']] },
    pad: { title: 'Padding', f: [['xPaddingBytes', '100-1000']] },
    mux: { title: 'XMUX', f: [['maxConcurrency', ''], ['maxConnections', '16'], ['cMaxReuseTimes', '0'], ['hMaxRequestTimes', '6-10'], ['hMaxReusableSecs', '300-600'], ['hKeepAlivePeriod', '0']] }
  };
  var MODES = '<option value="auto">auto</option><option value="packet-up">packet-up</option><option value="stream-up">stream-up</option><option value="stream-one">stream-one</option>';
  function field(f) { return '<label>' + f[0] + '<input class="ax-in" dir="ltr" id="ax-x-' + f[0] + '" placeholder="' + f[1] + '"></label>'; }
  function section(k) {
    return '<div class="ax-sec"><label class="ax-row"><span>' + SEC[k].title + '</span><input type="checkbox" id="ax-s-' + k + '"></label><div id="ax-b-' + k + '" style="display:none"><div class="ax-grid">' + SEC[k].f.map(field).join('') + '</div>' +
      (k === 'pad' ? '<label class="ax-row">Obfs padding<input type="checkbox" id="ax-obfs"></label>' : '') + '</div></div>';
  }
  function showSec(k) { byId('ax-b-' + k).style.display = byId('ax-s-' + k).checked ? '' : 'none'; }
  var helper = null;
  function helperNote(el) {
    function draw() { el.textContent = helper ? '✅ XHTTP کامل فعاله؛ همه‌ی حالت‌ها.' : '⚠️ Durable Object فعال نیست: لینک‌ها خودکار stream-one ساخته می‌شن. برای دامنه‌ی شخصی، gRPC رو در کلودفلر روشن کن. برای همه‌ی حالت‌ها با ویزارد یه بار Update بزن.'; }
    if (helper !== null) { draw(); return; }
    fetch('/api/xh-check').then(function (r) { return r.text(); }).then(function (t) { helper = t === 'xh-ok'; draw(); }).catch(function () {});
  }
  var path = byId('input-ws-path');
  if (path) {
    path.parentElement.insertAdjacentElement('afterend', make(
      '<div style="grid-column:1/-1">' +
      '<div class="ax-card"><div class="ax-row"><span>🔁 تعویض خودکار Path</span><input type="checkbox" id="ax-rot"></div><div class="ax-row">هر <input type="number" min="1" id="ax-rot-n" class="ax-in" value="24" style="width:90px"><select id="ax-rot-u" class="ax-in" style="width:110px"><option value="60">ساعت</option><option value="1440">روز</option></select> یک‌بار</div><div style="opacity:.7">بعد از هر تعویض، کلاینت باید ساب رو آپدیت کنه (Path قبلی ۱۲ ساعت قبوله).</div></div>' +
      '<div class="ax-card">Transmission<select id="ax-net" class="ax-in"><option value="ws">WebSocket</option><option value="xhttp">XHTTP</option></select>' +
      '<div id="ax-xbox">Mode<select id="ax-mode" class="ax-in">' + MODES + '</select><div id="ax-help" style="opacity:.8;margin:6px 0"></div>' +
      section('up') + section('pad') + section('mux') +
      '<label class="ax-row ax-sec">No SSE Header<input type="checkbox" id="ax-nosse"></label><label class="ax-row">No gRPC Header<input type="checkbox" id="ax-nogrpc"></label></div></div></div>'));
    byId('ax-net').onchange = function () { byId('ax-xbox').style.display = this.value === 'xhttp' ? '' : 'none'; if (this.value === 'xhttp') helperNote(byId('ax-help')); };
    Object.keys(SEC).forEach(function (k) { byId('ax-s-' + k).onchange = function () { showSec(k); }; });
  }
  function fillStream(ib) {
    if (!byId('ax-net')) return;
    var x = {};
    try { x = ib && ib.xh_extra ? JSON.parse(ib.xh_extra) : {}; } catch (e) {}
    byId('ax-net').value = (ib && ib.network) || 'ws';
    byId('ax-mode').value = (ib && ib.xh_mode) || 'packet-up';
    byId('ax-net').onchange();
    Object.keys(SEC).forEach(function (k) {
      var on = false;
      SEC[k].f.forEach(function (f) {
        var v = k === 'mux' ? (x.xmux || {})[f[0]] : x[f[0]];
        var has = v !== undefined && v !== '';
        if (has) on = true;
        byId('ax-x-' + f[0]).value = has ? v : '';
      });
      if (k === 'pad' && x.obfs === 1) on = true;
      if (!on) SEC[k].f.forEach(function (f) { byId('ax-x-' + f[0]).value = f[1]; });
      byId('ax-s-' + k).checked = on; showSec(k);
    });
    byId('ax-nosse').checked = !!x.noSSEHeader; byId('ax-nogrpc').checked = !!x.noGRPCHeader; byId('ax-obfs').checked = x.obfs === 1;
    var m = (ib && ib.path_rotate_min) || 0, u = m && m % 1440 === 0 ? 1440 : 60;
    byId('ax-rot').checked = m > 0; byId('ax-rot-u').value = String(u); byId('ax-rot-n').value = m ? Math.max(1, Math.round(m / u)) : 24;
  }
  function readStream(body) {
    if (!byId('ax-net')) return;
    var x = { xmux: {}, noSSEHeader: byId('ax-nosse').checked ? 1 : 0, noGRPCHeader: byId('ax-nogrpc').checked ? 1 : 0, obfs: byId('ax-s-pad').checked && byId('ax-obfs').checked ? 1 : 0 };
    Object.keys(SEC).forEach(function (k) {
      var on = byId('ax-s-' + k).checked;
      SEC[k].f.forEach(function (f) { var v = on ? byId('ax-x-' + f[0]).value.trim() : ''; if (k === 'mux') x.xmux[f[0]] = v; else x[f[0]] = v; });
    });
    body.network = byId('ax-net').value; body.xh_mode = byId('ax-mode').value; body.xh_extra = x;
    body.path_rotate_min = byId('ax-rot').checked && body.ws_path ? (parseInt(byId('ax-rot-n').value, 10) || 24) * Number(byId('ax-rot-u').value) : 0;
  }

  /* ---- سهمیه‌ی روزانه ---- */
  var resetMin = 225, formIb = null;
  function two(n) { return (n < 10 ? '0' : '') + n; }
  function dur(ms) { var s = Math.max(0, Math.floor(ms / 1000)); return two(Math.floor(s / 3600)) + ':' + two(Math.floor(s / 60) % 60) + ':' + two(s % 60); }
  function clock() { return two(Math.floor(resetMin / 60)) + ':' + two(resetMin % 60); }
  var anchor = byId('input-name');
  if (anchor) {
    anchor.parentElement.insertAdjacentElement('afterend', make(
      '<div class="ax-card" style="grid-column:1/-1"><label class="ax-row"><span>📅 محدودیت حجم این اینباند</span><input type="checkbox" id="ax-d-on"></label>' +
      '<div class="ax-row"><span id="ax-d-timer" dir="rtl" style="opacity:.8"></span><button type="button" class="ax-ghost" id="ax-d-clock"></button></div>' +
      '<div class="ax-grid"><label>حجم هر بازه (GB)<input type="number" step="any" min="0.01" id="ax-d-gb" class="ax-in"></label><label>مدت بازه (ساعت، تا ۲۴)<input type="number" min="1" max="24" id="ax-d-h" class="ax-in"></label></div></div>'));
    byId('ax-d-clock').onclick = function () {
      var o = overlay('<b>ساعت ریست روزانه</b><div class="ax-grid" style="margin:12px 0"><label>ساعت (۰ تا ۲۳)<input type="number" min="0" max="23" class="ax-in" data-h></label><label>دقیقه<input type="number" min="0" max="59" class="ax-in" data-m></label></div><button type="button" class="ax-btn" style="width:100%">ثبت</button>');
      o.querySelector('[data-h]').value = Math.floor(resetMin / 60);
      o.querySelector('[data-m]').value = resetMin % 60;
      o.querySelector('.ax-btn').onclick = function () {
        var h = Math.min(23, Math.max(0, parseInt(o.querySelector('[data-h]').value, 10) || 0));
        var m = Math.min(59, Math.max(0, parseInt(o.querySelector('[data-m]').value, 10) || 0));
        resetMin = h * 60 + m; byId('ax-d-clock').textContent = '⏰ ریست ' + clock(); o.remove();
      };
    };
  }
  function fillDaily(u) {
    if (!byId('ax-d-on')) return;
    formIb = u || null;
    byId('ax-d-on').checked = u ? u.daily_on === 1 : true;
    byId('ax-d-gb').value = (u && u.daily_limit_gb) || 7.6;
    byId('ax-d-h').value = (u && u.daily_window_h) || 24;
    resetMin = u && u.daily_reset_min !== null && u.daily_reset_min !== undefined ? u.daily_reset_min : 225;
    byId('ax-d-clock').textContent = '⏰ ریست ' + clock();
  }
  function readDaily(body) {
    if (!byId('ax-d-on')) return;
    body.daily_on = byId('ax-d-on').checked ? 1 : 0;
    body.daily_limit_gb = byId('ax-d-gb').value || 7.6;
    body.daily_window_h = byId('ax-d-h').value || 24;
    body.daily_reset_min = resetMin;
    body.daily_tz = -new Date().getTimezoneOffset();
  }
  setInterval(function () {
    var now = Date.now();
    var t = byId('ax-d-timer');
    if (t) t.textContent = formIb && formIb.daily_on === 1 && formIb.daily_resets_at > now ? 'گذشته ' + dur(now - formIb.daily_start) + ' | مانده ' + dur(formIb.daily_resets_at - now) : '';
    Array.prototype.forEach.call(document.querySelectorAll('[data-ax-end]'), function (el) {
      var end = Number(el.getAttribute('data-ax-end'));
      el.textContent = end > now ? 'گذشته ' + dur(now - Number(el.getAttribute('data-ax-start'))) + ' | تا ریست ' + dur(end - now) : 'ریست شد؛ صفحه رو تازه کن';
    });
  }, 1000);

  /* ---- اتصال به توابع پنل ---- */
  var oReset = window.alisResetInboundExtra, oFill = window.alisFillInboundExtra, oApi = window.alisApi, oCard = window.alisInboundCard;
  window.alisResetInboundExtra = function () { oReset(); fillStream(null); fillDaily(null); };
  window.alisFillInboundExtra = function (ib) { oFill(ib); fillStream(ib); fillDaily(ib); };
  window.alisApi = function (url, method, body) {
    if (body && (method === 'POST' || method === 'PUT') && !body.axQuick && url.indexOf('/api/inbounds') === 0 && body.name !== undefined) { readStream(body); readDaily(body); }
    return oApi(url, method, body);
  };
  window.alisInboundCard = function (ib) {
    var html = oCard(ib);
    var used = ib.daily_used_gb || 0, on = ib.daily_on === 1, pct = on ? Math.min(100, used / ib.daily_limit_gb * 100) : 0;
    var bar = '<div class="ax-card"><div class="ax-row"><span>📅 مصرف این بازه</span><span dir="ltr">' + used.toFixed(2) + (on ? ' / ' + ib.daily_limit_gb : ' / ∞') + ' GB</span></div>' +
      (on ? '<div style="height:6px;background:#64748b44;border-radius:9px"><div style="height:6px;border-radius:9px;width:' + pct + '%;background:' + (pct >= 100 ? '#ef4444' : '#22c55e') + '"></div></div><div style="margin-top:6px;opacity:.7" data-ax-start="' + ib.daily_start + '" data-ax-end="' + ib.daily_resets_at + '"></div>' : '') + '</div>';
    return html.slice(0, -6) + bar + '</div>';
  };

  /* ---- ساخت سریع ---- */
  function hostOf(line) {
    var s = line.trim(), i = s.indexOf('://');
    if (i !== -1) s = s.slice(i + 3);
    s = s.split('/')[0].split(':')[0].toLowerCase();
    return s.indexOf('.') > 0 && new RegExp('^[a-z0-9.-]+$').test(s) ? s : '';
  }
  var fab = make('<button type="button" class="ax-btn ax-fab" title="ساخت سریع">+</button>');
  document.body.appendChild(fab);
  function domainCard(list, value) {
    var c = make('<div class="ax-card" data-card><div class="ax-row"><span>🌐 دامنه</span><button type="button" class="ax-ghost" data-rm>حذف</button></div>' +
      '<label>✏️ نام اینباند<div class="ax-row"><input class="ax-in" dir="ltr" data-nm maxlength="60" placeholder="..." style="flex:1"><button type="button" class="ax-ghost" data-nr title="اسم خودکار دوباره">🔄</button></div></label>' +
      '<input class="ax-in" dir="ltr" data-h placeholder="aus.alisv.ir">' +
      '<div class="ax-grid" style="margin-top:8px"><label>Transmission<select class="ax-in" data-n><option value="ws">WebSocket</option><option value="xhttp">XHTTP</option></select></label><label data-mw style="display:none">Mode<select class="ax-in" data-m>' + MODES + '</select></label>' +
      '<label>Fingerprint<select class="ax-in" data-f><option value="random">random</option><option value="chrome">chrome</option><option value="firefox">firefox</option><option value="safari">safari</option><option value="ios">ios</option><option value="android">android</option></select></label>' +
      '<label>تعویض Path (ساعت، ۰=خاموش)<input type="number" min="0" class="ax-in" data-r value="0"></label></div>' +
      '<div class="ax-sec"><label class="ax-row"><span>📅 محدودیت حجم این اینباند</span><input type="checkbox" data-q checked></label><div class="ax-grid"><label>حجم (GB)<input type="number" step="any" min="0.01" class="ax-in" data-gb value="7.6"></label><label>بازه (ساعت)<input type="number" min="1" max="24" class="ax-in" data-wh value="24"></label></div><label>ساعت ریست<input type="time" class="ax-in" data-t value="03:45"></label></div>' +
      '<div data-note style="opacity:.8"></div></div>');
    var h = c.querySelector('[data-h]'), n = c.querySelector('[data-n]');
    h.value = value || '';
    c.querySelector('[data-m]').value = 'packet-up';
    n.onchange = function () { var x = n.value === 'xhttp'; c.querySelector('[data-mw]').style.display = x ? '' : 'none'; if (x) helperNote(c.querySelector('[data-note]')); else c.querySelector('[data-note]').textContent = ''; };
    c.querySelector('[data-rm]').onclick = function () { if (list.children.length > 1) c.remove(); };
    h.addEventListener('paste', function (e) {
      var parts = e.clipboardData.getData('text').split(new RegExp('[^A-Za-z0-9.:/_-]+')).filter(Boolean);
      if (parts.length < 2) return;
      e.preventDefault(); h.value = parts[0];
      parts.slice(1).forEach(function (p) { domainCard(list, p); });
    });
    list.appendChild(c);
    var nm = c.querySelector('[data-nm]');
    nm.setAttribute('data-auto', '1');
    nm.oninput = function () { nm.removeAttribute('data-auto'); };
    c.querySelector('[data-nr]').onclick = function () { nm.setAttribute('data-auto', '1'); nm.value = ''; fillName(list, nm); };
    fillName(list, nm);
  }
  /* اسم خودکار مثل حالت عادی (مخفف کشور + شماره)، بدون تکرار با بقیه‌ی کادرها */
  async function fillName(list, input) {
    var first = await alisSuggestName('inbound');
    if (input.getAttribute('data-auto') !== '1') return;
    var prefix = first.replace(new RegExp('[0-9]+$'), ''), used = {};
    (window.allInbounds || []).forEach(function (x) { used[String(x.name).toLowerCase()] = 1; });
    Array.prototype.forEach.call(list.querySelectorAll('[data-nm]'), function (el) { if (el !== input) used[el.value.trim().toLowerCase()] = 1; });
    var k = 1;
    while (used[(prefix + k).toLowerCase()]) k++;
    input.value = prefix + k;
  }
  fab.onclick = function () {
    var o = overlay('<div class="ax-row"><b>⚡ ساخت سریع</b><button type="button" class="ax-ghost" data-x>✕</button></div><div style="font-size:12px;opacity:.8">هر دامنه باید واقعاً به همین ورکر برسه.</div><div data-list></div>' +
      '<button type="button" class="ax-ghost" style="width:100%" data-add>+ دامنه‌ی دیگه</button>' +
      '<button type="button" class="ax-btn" style="width:100%" data-go>بساز</button><div data-s style="margin-top:10px;font-size:12px"></div>');
    var list = o.querySelector('[data-list]'), go = o.querySelector('[data-go]'), st = o.querySelector('[data-s]');
    domainCard(list, '');
    o.querySelector('[data-add]').onclick = function () { domainCard(list, ''); };
    o.querySelector('[data-x]').onclick = function () { o.remove(); };
    go.onclick = async function () {
      var seen = {}, items = [];
      Array.prototype.forEach.call(list.querySelectorAll('[data-card]'), function (c) {
        var h = hostOf(c.querySelector('[data-h]').value);
        var it = { h: h, n: c.querySelector('[data-n]').value, m: c.querySelector('[data-m]').value, f: c.querySelector('[data-f]').value, r: Math.max(0, parseInt(c.querySelector('[data-r]').value, 10) || 0), q: c.querySelector('[data-q]').checked ? 1 : 0, gb: c.querySelector('[data-gb]').value || 7.6, wh: c.querySelector('[data-wh]').value || 24, t: (c.querySelector('[data-t]').value || '03:45').split(':') };
        it.el = c.querySelector('[data-nm]');
        var key = h + it.n + it.m;
        if (h && !seen[key]) { seen[key] = 1; items.push(it); }
      });
      if (!items.length) { st.textContent = 'حداقل یک دامنه‌ی معتبر وارد کن.'; return; }
      go.disabled = true;
      await loadUsers(true);
      var taken = {};
      (window.allInbounds || []).forEach(function (x) { taken[String(x.name).toLowerCase()] = 1; });
      for (var j = 0; j < items.length; j++) {
        var el = items[j].el;
        if (!el.value.trim()) el.setAttribute('data-auto', '1');
        if (el.getAttribute('data-auto') === '1' && (!el.value.trim() || taken[el.value.trim().toLowerCase()])) await fillName(list, el);
        var nv = el.value.trim();
        if (taken[nv.toLowerCase()]) { st.textContent = 'اسم «' + nv + '» تکراریه، عوضش کن.'; go.disabled = false; return; }
        taken[nv.toLowerCase()] = 1;
        items[j].name = nv;
      }
      var names = [], sort = (window.allInbounds || []).length;
      for (var i = 0; i < items.length; i++) {
        var it = items[i], name = it.name;
        st.textContent = 'ساخت اینباند ' + (i + 1) + ' از ' + items.length + ' ...';
        var ok = await oApi('/api/inbounds', 'POST', {
          axQuick: 1, name: name, protocols: ['vless'], port: '443', tls: 'on', address: it.h, ws_host: it.h, sni: it.h, ips: it.h,
          ws_path: '/' + window.alisRandHex(4), fingerprint: it.f, alpn: 'h3,h2,http/1.1', user_ipv6_enabled: 1, enable_direct: 1,
          network: it.n, xh_mode: it.m, path_rotate_min: it.r * 60, sort_order: ++sort,
          daily_on: it.q, daily_limit_gb: it.gb, daily_window_h: it.wh, daily_reset_min: Number(it.t[0]) * 60 + Number(it.t[1]), daily_tz: -new Date().getTimezoneOffset()
        });
        if (ok) { names.push(name); window.allInbounds.push({ name: name }); }
      }
      await loadUsers(true);
      var ids = (window.allInbounds || []).filter(function (x) { return names.indexOf(x.name) !== -1; }).map(function (x) { return x.id; });
      if (!ids.length) { st.textContent = 'اینباندی ساخته نشد.'; go.disabled = false; return; }
      var user = await alisSuggestName('user');
      var made = await oApi('/api/users', 'POST', { axQuick: 1, username: user, inbound_ids: ids });
      if (!made) { st.textContent = 'اینباندها ساخته شدن ولی کاربر ساخته نشد.'; return; }
      await loadUsers(true);
      var link = getSubLink(user);
      st.innerHTML = '<div></div><input class="ax-in" dir="ltr" readonly><button type="button" class="ax-btn" style="width:100%;margin-top:8px">📋 کپی لینک ساب</button>';
      st.firstChild.textContent = '✅ ' + ids.length + ' اینباند و کاربر ' + user + ' ساخته شد.';
      st.querySelector('input').value = link;
      st.querySelector('button').onclick = function () { navigator.clipboard.writeText(link); this.textContent = 'کپی شد ✓'; };
    };
  };
  if (typeof renderInbounds === 'function') renderInbounds();
})();
</script>
	${COMMON_WAVES_SCRIPT}
	  ${ALIS_ST_ADMIN}
</body>
</html>`,
	status: `<!DOCTYPE html>
<html lang="fa" dir="rtl" class="dark">
<head>
	<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg%20viewBox%3D%220%200%2064%2064%22%20width%3D%2264%22%20height%3D%2264%22%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20aria-hidden%3D%22true%22%3E%3Cdefs%3E%3ClinearGradient%20id%3D%22alg%22%20x1%3D%220%22%20y1%3D%220%22%20x2%3D%221%22%20y2%3D%221%22%3E%3Cstop%20offset%3D%220%22%20stop-color%3D%22%2322d3ee%22%2F%3E%3Cstop%20offset%3D%22.55%22%20stop-color%3D%22%236366f1%22%2F%3E%3Cstop%20offset%3D%221%22%20stop-color%3D%22%23a855f7%22%2F%3E%3C%2FlinearGradient%3E%3C%2Fdefs%3E%3Crect%20width%3D%2264%22%20height%3D%2264%22%20rx%3D%2216%22%20fill%3D%22url(%23alg)%22%2F%3E%3Cpath%20d%3D%22M20%2047%20L32%2017%20L44%2047%22%20fill%3D%22none%22%20stroke%3D%22%23fff%22%20stroke-width%3D%225%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%2F%3E%3Cpath%20d%3D%22M25.5%2037%20H38.5%22%20stroke%3D%22%23fff%22%20stroke-width%3D%225%22%20stroke-linecap%3D%22round%22%2F%3E%3Ccircle%20cx%3D%2232%22%20cy%3D%2212.5%22%20r%3D%223.5%22%20fill%3D%22%23fff%22%20opacity%3D%22.92%22%2F%3E%3C%2Fsvg%3E">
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
${ALIS_SKIN}
<style>
.st-hero{text-align:center;margin-bottom:18px}
.st-orb{--v:100;--t:100;position:relative;width:220px;height:220px;margin:0 auto 14px}
.st-ring{position:absolute;border-radius:50%;-webkit-mask:radial-gradient(farthest-side,transparent calc(100% - 10px),#000 calc(100% - 9px));mask:radial-gradient(farthest-side,transparent calc(100% - 10px),#000 calc(100% - 9px))}
.st-ring-v{inset:0;background:conic-gradient(#22d3ee calc(var(--v)*1%),rgba(34,211,238,.12) 0)}
.st-ring-t{inset:18px;background:conic-gradient(#a855f7 calc(var(--t)*1%),rgba(168,85,247,.12) 0)}
.st-core{position:absolute;inset:40px;display:flex;flex-direction:column;align-items:center;justify-content:center}
.st-core b{font-size:28px;color:#fff;font-variant-numeric:tabular-nums}
.st-core span{font-size:11px;color:#a1a1aa}
.st-name{font-size:24px;font-weight:800;color:#fff}
.st-legend{display:flex;justify-content:center;gap:16px;font-size:11px;color:#a1a1aa;margin-top:6px}
.st-legend i{display:inline-block;width:8px;height:8px;border-radius:50%;margin-left:5px}
.st-brand{font-size:11px;color:#71717a;margin-top:8px}
#status-card{border-radius:999px!important;padding:10px 16px!important;margin-bottom:18px!important}
.st-meters{display:flex;flex-direction:column;margin-bottom:22px;border:1px solid rgba(255,255,255,.08);border-radius:20px;background:rgba(8,12,24,.7)}
.st-meters>div{background:none!important;border:0!important;box-shadow:none!important;padding:14px 16px!important}
.st-meters>div+div{border-top:1px solid rgba(255,255,255,.07)!important}
.st-meters span{font-size:12px!important}
.st-box{border:1px solid rgba(255,255,255,.08);border-radius:20px;background:rgba(8,12,24,.7);padding:16px;margin-bottom:22px}
.st-box h2{font-size:13px;font-weight:700;margin-bottom:10px;color:#fff}
.st-chips{display:flex;flex-wrap:wrap;gap:8px}
.st-chips span{font-size:12px;padding:6px 12px;border-radius:999px;border:1px solid rgba(34,211,238,.35);color:#a5f3fc}
.st-actions{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.st-actions>button{flex-direction:column;justify-content:center!important;gap:8px;text-align:center;border-radius:18px!important;padding:16px 10px!important;font-size:12px}
.st-actions>button>span:first-child{flex-direction:column}
.st-actions>button:first-child{grid-column:1/-1;background:linear-gradient(120deg,#0e7490,#6d28d9)!important;color:#fff!important;border:0!important}
.st-actions>button:first-child *{color:#fff!important}
.st-steps{list-style:decimal;padding-right:20px;font-size:12px;line-height:2;color:#d4d4d8}
.st-hint{font-size:11px;color:#a1a1aa;margin-top:8px}
</style>
</head>
<body class="bg-gray-50 text-gray-900 dark:bg-amoled-bg dark:text-zinc-100 min-h-screen flex flex-col items-center py-12 px-4 overflow-x-hidden">
	<div class="w-full max-w-xl glass rounded-md shadow-2xl p-6 md:p-8 relative overflow-hidden z-10">
		<div class="absolute -left-12 -top-12 w-40 h-40 bg-blue-500/10 rounded-full blur-3xl pointer-events-none"></div>
		<div class="absolute -right-12 -bottom-12 w-40 h-40 bg-purple-500/10 rounded-full blur-3xl pointer-events-none"></div>
		<div class="st-hero relative z-10">
<div class="st-orb" id="st-orb"><div class="st-ring st-ring-v"></div><div class="st-ring st-ring-t"></div>
<div class="st-core"><b id="st-big" dir="ltr">-</b><span id="st-big-label">مصرف شده</span><small id="st-pct"></small></div></div>
<p id="display-username" class="st-name" dir="ltr"></p>
<p id="display-flag" class="text-2xl" style="display:none;"></p>
<div class="st-legend"><span><i style="background:#22d3ee"></i>حجم باقی‌مانده</span><span><i style="background:#a855f7"></i>زمان باقی‌مانده</span></div>
<p class="st-brand">پنل علیرضا، وضعیت اشتراک</p>
<div id="live-connections-badge" style="display: none !important;"><span class="w-2 h-2"></span><span id="live-connections-text"></span></div>
</div>
<div id="status-card" class="mb-6 rounded-md p-4 text-center border font-bold relative z-10 transition duration-300">
			<span id="status-text" class="text-sm">در حال بارگذاری وضعیت...</span>
		</div>
		<div id="st-meters" class="st-meters relative z-10">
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
						<svg class="w-3.5 h-3.5 text-green-600" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 3l1.9 5.6 5.6 1.9-5.6 1.9L12 18l-1.9-5.6-5.6-1.9 5.6-1.9z"></path></svg>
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
		<div id="st-servers-box" class="st-box relative z-10" style="display:none"><h2>سرورهای این اشتراک</h2><div id="st-servers" class="st-chips"></div></div>
<div class="border-t border-gray-100 dark:border-zinc-800 pt-6 relative z-10">
			<h2 class="text-sm font-bold mb-4 flex items-center gap-2">
				<svg class="w-4 h-4 text-green-600" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z"></path></svg>
				دریافت کـانفـیگ و اشتراک‌ها
			</h2>
			<div class="st-actions">
				<button onclick="copyTextSub()" class="w-full flex justify-between items-center px-4 py-3 bg-white dark:bg-amoled-card border border-gray-200 dark:border-amoled-border hover:border-indigo-500 dark:hover:border-indigo-500 rounded-md text-xs font-medium transition shadow-sm">
					<span class="flex items-center gap-2"><svg class="w-4 h-4 text-indigo-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1"></path></svg> کپی لینک ساب‌اسکریپشن متنی</span>
					<span class="text-indigo-500">کپی</span>
				</button>
				<button onclick="showSubQr()" class="w-full flex justify-between items-center px-4 py-3 bg-white dark:bg-amoled-card border border-gray-200 dark:border-amoled-border hover:border-amber-500 dark:hover:border-amber-500 rounded-md text-xs font-medium transition shadow-sm">
					<span class="flex items-center gap-2"><svg class="w-4 h-4 text-amber-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 4v1m6 11h2m-6 0h-2v4m0-11v3m0 0h.01M12 12h4.01M16 20h4M4 12h4m12 0h.01M5 8h2a1 1 0 001-1V5a1 1 0 00-1-1H5a1 1 0 00-1 1v2a1 1 0 001 1zm14 0h2a1 1 0 001-1V5a1 1 0 00-1-1h-2a1 1 0 00-1 1v2a1 1 0 001 1zM5 19h2a1 1 0 001-1v-2a1 1 0 00-1-1H5a1 1 0 00-1 1v2a1 1 0 001 1z"></path></svg> دریافت کیوآر کد ساب</span>
					<span class="text-amber-500">نمایش</span>
				</button>
				<button onclick="copyvIeesConfig()" class="w-full flex justify-between items-center px-4 py-3 bg-white dark:bg-amoled-card border border-gray-200 dark:border-amoled-border hover:border-blue-500 dark:hover:border-blue-500 rounded-md text-xs font-medium transition shadow-sm">
					<span class="flex items-center gap-2"><svg class="w-4 h-4 text-blue-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 3l1.9 5.6 5.6 1.9-5.6 1.9L12 18l-1.9-5.6-5.6-1.9 5.6-1.9z"></path></svg> کپی کـانفـیگ vIees (مستقیم)</span>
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
		<div class="st-box relative z-10 w-full mt-6"><h2>وصل شدن در سه قدم</h2>
<ol class="st-steps"><li>یکی از برنامه‌های پایین صفحه رو نصب کن.</li><li>لینک ساب رو کپی کن و توی برنامه اضافه‌اش کن.</li><li>اشتراک رو آپدیت کن، یه سرور رو انتخاب کن و وصل شو.</li></ol>
<p class="st-hint">اگه اتصال گیر کرد، قطع کن و چند ثانیه بعد دوباره وصل شو.</p></div>
<div id="st-dl" class="border-t border-gray-100 dark:border-zinc-800 pt-6 mt-6 relative z-10 w-full">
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
			navigator.clipboard.writeText(getvIeesLink()).then(() => alisToast('✅ کـانفـیگ vIees با موفقیت کپی شد!'));
		}
		function copyTextSub() {
			const link = window.location.protocol + '//' + getHost() + '/sub/' + encodeURIComponent(window.statusUser.sub_token || window.statusUser.username);
			navigator.clipboard.writeText(link).then(() => alisToast('✅ لینک ساب متنی کپی شد!'));
		}
		function copySingboxSub() {
			const link = window.location.protocol + '//' + getHost() + '/singbox/' + encodeURIComponent(window.statusUser.sub_token || window.statusUser.username);
			navigator.clipboard.writeText(link).then(() => alisToast('✅ لینک ساب Sing-box کپی شد!'));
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
				statusText.innerText = '✅ اشتراک فعال است';
			}
		});
		window.addEventListener('click', (e) => {
			if (e.target.id === 'qr-modal') toggleQrModal(false);
		});
	</script>
	${ALIS_ST_LOOK}
<script>
(function(){
 function g(i){return document.getElementById(i);}
 var busy=false;
 function sync(){
  var orb=g('st-orb'), used=g('used-vol').textContent, unlimited=g('limit-vol').textContent.trim()==='نامحدود';
  orb.style.setProperty('--v', unlimited?100:100-(parseFloat(g('volume-progress').style.width)||0));
  orb.style.setProperty('--t', parseFloat(g('expiry-progress').style.width)||0);
  var pct=unlimited?'حجم نامحدود':Math.round(100-(parseFloat(g('volume-progress').style.width)||0))+'٪ باقی‌مانده';
  if(g('st-pct').textContent!==pct) g('st-pct').textContent=pct;
  if(g('st-big').textContent!==used) g('st-big').textContent=used;
 }
 new MutationObserver(sync).observe(g('st-meters'),{subtree:true,childList:true,attributes:true});
 window.addEventListener('load',function(){
  sync();
  var names=(window.statusUser&&window.statusUser.inbound_names)||[];
  names.forEach(function(n){var c=document.createElement('span');c.textContent=n;g('st-servers').appendChild(c);});
  if(names.length) g('st-servers-box').style.display='';
 });
})();
</script>
${COMMON_WAVES_SCRIPT.replace("if (!canvas) return;", "if (!canvas || window.__stNoWaves) return;")}
</body>
</html>`,
};

// XHTTP: حالت‌های packet-up / stream-up رو با Durable Object (binding به اسم XH) به stream-one تبدیل می‌کنه
const XH_ROUTE = /^(.*\/ib\d+(?:\/loc-\d+)?)(?:\/([^\/]+))?(?:\/(\d+))?\/?$/;

export class XhttpSession {
	constructor(state, env) {
		this.state = state;
		this.env = env;
		this.next = 0;
		this.pending = new Map();
		this.pendingBytes = 0;
		this.started = false;
		this.closed = false;
		this.upload = new ReadableStream({ start: (c) => { this.ctrl = c; }, cancel: () => { this.closed = true; } });
	}
	close() {
		if (this.closed) return;
		this.closed = true;
		this.pending.clear();
		try { this.ctrl.close(); } catch (e) {}
	}
	push(u8) {
		if (!this.closed && u8.byteLength) this.ctrl.enqueue(u8);
	}
	// اگه درخواست دانلود تا ۳۰ ثانیه نرسه، نشست دور ریخته می‌شه
	arm() {
		if (this.timer || this.started) return;
		this.timer = setTimeout(() => { if (!this.started) this.close(); }, 30000);
	}
	async fetch(request) {
		const url = new URL(request.url);
		const m = url.pathname.match(XH_ROUTE);
		if (!m) return new Response("Not Found", { status: 404 });
		if (request.method === "GET") return this.download();
		if (this.closed) return new Response("closed", { status: 410 });
		this.arm();
		if (m[3] !== undefined) return this.packet(request, Number(m[3]));
		return this.streamUp(request);
	}
	// Durable Object فقط آپلود مرتب‌شده رو تحویل می‌ده؛ اتصال پروکسی و دانلود توی خود ورکر اجرا می‌شه
	download() {
		if (this.started) return new Response("conflict", { status: 409 });
		this.started = true;
		clearTimeout(this.timer);
		return new Response(this.upload, { status: 200, headers: { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" } });
	}
	async packet(request, seq) {
		const data = new Uint8Array(await request.arrayBuffer());
		if (seq >= this.next && !this.pending.has(seq)) {
			this.pending.set(seq, data);
			this.pendingBytes += data.byteLength;
		}
		while (this.pending.has(this.next)) {
			const chunk = this.pending.get(this.next);
			this.pending.delete(this.next++);
			this.pendingBytes -= chunk.byteLength;
			this.push(chunk);
		}
		if (this.pending.size > 200 || this.pendingBytes > 32 * 1048576) this.close();
		return new Response(null, { status: 200, headers: { "Cache-Control": "no-store" } });
	}
	streamUp(request) {
		let beat;
		const body = new ReadableStream({
			start: (out) => {
				// هدر 200 فوراً برمی‌گرده و هر ۳۰ ثانیه یه بایت پوشش می‌ره تا کلودفلر اتصال رو قطع نکنه
				beat = setInterval(() => { try { out.enqueue(new Uint8Array([88])); } catch (e) {} }, 30000);
				const pump = async () => {
					try {
						const reader = request.body.getReader();
						for (;;) {
							const { value, done } = await reader.read();
							if (done || this.closed) break;
							this.push(value);
						}
					} catch (e) {}
					clearInterval(beat);
					this.close();
					try { out.close(); } catch (e) {}
				};
				pump();
			},
			cancel: () => { clearInterval(beat); this.close(); },
		});
		return new Response(body, { status: 200, headers: { "X-Accel-Buffering": "no", "Cache-Control": "no-store", "Content-Type": "text/event-stream" } });
	}
}

// بازی‌های قفل ۲۰ ثانیه‌ای: کاملاً داخلی، بدون هیچ درخواست بیرونی
const GATE_SHELL = "<!doctype html><html lang=\"fa\" dir=\"rtl\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1,user-scalable=no\"><link rel=\"icon\" href=\"data:,\"><title>__T__</title><style>html,body{margin:0;height:100%;background:#0b1020;display:flex;align-items:center;justify-content:center;overflow:hidden}canvas{touch-action:none;width:min(100vw,75vh);height:min(133.33vw,100vh)}</style></head><body><canvas id=\"c\" width=\"360\" height=\"480\"></canvas><script>\nconst c=document.getElementById('c'),g=c.getContext('2d'),W=360,H=480;let score=0,over=false,mx=W/2,last=0;\nconst R=(x,y,w,h,f)=>{g.fillStyle=f;g.fillRect(x,y,w,h)},C=(x,y,r,f)=>{g.fillStyle=f;g.beginPath();g.arc(x,y,r,0,7);g.fill()},T=(s,y,n)=>{g.fillStyle='#fff';g.font='bold '+n+'px Tahoma';g.textAlign='center';g.fillText(s,W/2,y)},rnd=n=>Math.random()*n;\n__J__\nconst at=e=>{const b=c.getBoundingClientRect();return[(e.clientX-b.left)*W/b.width,(e.clientY-b.top)*H/b.height]};\nconst restart=()=>{score=0;over=false;reset()};\nc.onpointerdown=e=>{const[x,y]=at(e);mx=x;if(over)restart();else down(x,y)};\nc.onpointermove=e=>{mx=at(e)[0]};\nonkeydown=e=>{if(e.key.startsWith('Arrow')||e.key===' ')e.preventDefault();if(over&&e.key==='Enter')restart();else key(e.key)};\nfunction loop(n){const dt=Math.min(.033,(n-last)/1000||0);last=n;R(0,0,W,H,'#0b1020');step(over?0:dt);T('__T__ | امتیاز: '+score,28,18);if(over)T('باختی! برای دوباره بزن',H/2,22);requestAnimationFrame(loop)}\nrestart();requestAnimationFrame(loop);\n</script></body></html>";
const GATE_GAMES = [
	["مار", "let S,d,q,f,t;const food=()=>{do f=[rnd(18)|0,2+(rnd(22)|0)];while(S.some(a=>a[0]==f[0]&&a[1]==f[1]))};\nfunction reset(){S=[[9,12],[8,12],[7,12]];d=q=[1,0];t=0;food()}\nconst turn=(x,y)=>{if(x!=-d[0]||y!=-d[1])q=[x,y]};\nfunction down(x,y){const dx=x-S[0][0]*20-10,dy=y-S[0][1]*20-10;Math.abs(dx)>Math.abs(dy)?turn(Math.sign(dx),0):turn(0,Math.sign(dy))}\nfunction key(k){const m={ArrowUp:[0,-1],ArrowDown:[0,1],ArrowLeft:[-1,0],ArrowRight:[1,0]}[k];if(m)turn(...m)}\nfunction step(dt){if((t+=dt)>.13){t=0;d=q;const h=[S[0][0]+d[0],S[0][1]+d[1]];if(h[0]<0||h[0]>17||h[1]<2||h[1]>23||S.some(a=>a[0]==h[0]&&a[1]==h[1]))over=true;else{S.unshift(h);if(h[0]==f[0]&&h[1]==f[1]){score++;food()}else S.pop()}}\nR(0,39,W,1,'#334');S.forEach((a,i)=>R(a[0]*20+1,a[1]*20+1,18,18,i?'#22c55e':'#a3e635'));C(f[0]*20+10,f[1]*20+10,8,'#f43f5e')}"],
	["آجرشکن", "let b,x,y,vx,vy,p;const wall=()=>{b=[];for(let r=0;r<5;r++)for(let i=0;i<8;i++)b.push([i*45+2,50+r*22,r])};\nconst ball=()=>{x=p=mx=W/2;y=420;vx=150;vy=-230};\nfunction reset(){wall();ball()}function down(){}function key(k){if(k=='ArrowLeft')mx=Math.max(35,mx-40);if(k=='ArrowRight')mx=Math.min(325,mx+40)}\nfunction step(dt){p=Math.max(35,Math.min(325,mx));x+=vx*dt;y+=vy*dt;if(x<7||x>353){vx=-vx;x=Math.max(7,Math.min(353,x))}if(y<45){vy=Math.abs(vy)}\nif(vy>0&&y>433&&y<448&&Math.abs(x-p)<42){vy=-Math.abs(vy);vx=(x-p)*7}if(y>H)over=true;\nconst i=b.findIndex(a=>x>a[0]-6&&x<a[0]+47&&y>a[1]-6&&y<a[1]+24);if(i>=0){b.splice(i,1);vy=-vy;score++;if(!b.length)wall()}\nb.forEach(a=>R(a[0],a[1],41,18,['#f43f5e','#f97316','#eab308','#22c55e','#38bdf8'][a[2]]));R(p-35,440,70,10,'#e2e8f0');C(x,y,7,'#fff')}"],
	["پرنده", "let y,v,P,t;function reset(){y=200;v=0;P=[];t=1.4}function down(){v=-260}function key(k){if(k==' '||k=='ArrowUp')down()}\nfunction step(dt){v+=750*dt;y+=v*dt;if((t+=dt)>1.6){t=0;P.push({x:W,h:60+rnd(230),s:0})}\nfor(const p of P){p.x-=140*dt;R(p.x,0,52,p.h,'#10b981');R(p.x,p.h+140,52,H,'#10b981');if(p.x<102&&p.x+52>78&&(y-11<p.h||y+11>p.h+140))over=true;if(!p.s&&p.x+52<78){p.s=1;score++}}\nP=P.filter(p=>p.x>-60);if(y>H||y<0)over=true;C(90,y,13,'#facc15');C(95,y-4,3,'#000')}"],
	["موش‌کوب", "let m,t,life,miss;const pos=i=>[70+i%3*110,120+(i/3|0)*120],next=()=>{m=(m+1+(rnd(8)|0))%9;t=life=Math.max(.55,1.4-score*.04)};\nfunction reset(){m=0;miss=0;next()}function down(x,y){const[a,b]=pos(m);if(Math.hypot(x-a,y-b)<45){score++;next()}}\nfunction key(k){const i='123456789'.indexOf(k);if(i==m){score++;next()}}\nfunction step(dt){if((t-=dt)<0){if(++miss>=3)over=true;next()}for(let i=0;i<9;i++){const[a,b]=pos(i);C(a,b,44,'#1e293b');if(i==m){C(a,b,32,'#b45309');C(a-11,b-8,5,'#000');C(a+11,b-8,5,'#000');C(a,b+8,8,'#fda4af')}}T('خطا: '+miss+' از ۳',460,16)}"],
	["شکار ستاره", "let I,t,life;function reset(){I=[];t=0;life=3;mx=W/2}function down(){}function key(k){if(k=='ArrowLeft')mx=Math.max(30,mx-45);if(k=='ArrowRight')mx=Math.min(330,mx+45)}\nfunction step(dt){if((t+=dt)>.7){t=0;I.push({x:20+rnd(320),y:40,b:rnd(1)<.3,v:120+rnd(80)+score*4})}\nI=I.filter(o=>{o.y+=o.v*dt;if(o.y>425&&o.y<455&&Math.abs(o.x-mx)<42){if(o.b){if(--life<1)over=true}else score++;return false}C(o.x,o.y,12,o.b?'#ef4444':'#fde047');return o.y<H});\nR(mx-32,440,64,14,'#38bdf8');T('جان: '+life,52,16)}"],
];
function gatePage() {
	const i = Math.floor(Math.random() * (GATE_GAMES.length + 2));
	if (i >= GATE_GAMES.length) return i === GATE_GAMES.length ? HTML_TEMPLATES.lost : HTML_TEMPLATES.monster;
	const [title, code] = GATE_GAMES[i];
	return GATE_SHELL.replaceAll("__T__", title).replace("__J__", () => code);
}

export default {
	...PANEL_APP,
	async fetch(request, env, ctx) {
		// تا ۲۰ ثانیه بعد از دیپلوی هیچ کدی از پنل اجرا نمی‌شه
		const born = Math.max(globalThis.__ALIS_AT || 0, Date.parse(env.CF_VERSION_METADATA?.timestamp || "") || 0);
		const left = Math.ceil((born + 20000 - Date.now()) / 1000);
		if (left > 0) {
			return new Response(gatePage(), {
				status: 503,
				headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Retry-After": String(left), "Refresh": String(left), "X-Alis-Gate": "1" },
			});
		}
		const url = new URL(request.url);
		XH_READY = !!env.XH;
		if (url.pathname === "/api/xh-check") return new Response(env.XH ? "xh-ok" : "no");
		const m = url.pathname.match(XH_ROUTE);
		const isSession = m && m[2] && env.XH && !url.pathname.startsWith("/api/")
			&& (request.method === "GET" || request.method === "POST")
			&& (request.headers.get("Upgrade") || "").toLowerCase() !== "websocket";
		if (isSession) {
			const session = env.XH.get(env.XH.idFromName(m[2]));
			if (request.method === "POST") return session.fetch(request);
			const up = await session.fetch(request);
			if (up.status !== 200) return up;
			const inner = new Request(url.origin + m[1] + "/", { method: "POST", headers: request.headers, body: up.body, duplex: "half" });
			const res = await PANEL_APP.fetch(inner, env, ctx);
			if (res.status !== 200) { up.body.cancel().catch(() => {}); return res; }
			const headers = new Headers(res.headers);
			headers.set("Content-Type", "text/event-stream");
			return new Response(res.body, { status: 200, headers });
		}
		return PANEL_APP.fetch(request, env, ctx);
	},
};
