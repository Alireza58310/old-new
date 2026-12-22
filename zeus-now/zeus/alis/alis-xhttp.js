// ورکر کمکی XHTTP برای پنل Alis: حالت‌های packet-up و stream-up (و auto) رو به stream-one تبدیل می‌کنه.
// به‌عنوان ماژول اصلی کنار panel.js دپلوی می‌شه و به Durable Object با اسم XH نیاز داره.
import panel from "./panel.js";

const ROUTE = /^(.*\/ib\d+(?:\/loc-\d+)?)(?:\/([^\/]+))?(?:\/(\d+))?\/?$/;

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
		const m = url.pathname.match(ROUTE);
		if (!m) return new Response("Not Found", { status: 404 });
		if (request.method === "GET") return this.download(request, url.origin + m[1]);
		if (this.closed) return new Response("closed", { status: 410 });
		this.arm();
		if (m[3] !== undefined) return this.packet(request, Number(m[3]));
		return this.streamUp(request);
	}
	async download(request, base) {
		if (this.started) return new Response("conflict", { status: 409 });
		this.started = true;
		clearTimeout(this.timer);
		const inner = new Request(base + "/", { method: "POST", headers: request.headers, body: this.upload, duplex: "half" });
		const ctx = { waitUntil: (p) => this.state.waitUntil(p), passThroughOnException() {} };
		const res = await panel.fetch(inner, this.env, ctx);
		if (res.status !== 200) { this.close(); return res; }
		const headers = new Headers(res.headers);
		headers.set("Content-Type", "text/event-stream");
		return new Response(res.body, { status: 200, headers });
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

export default {
	async fetch(request, env, ctx) {
		const url = new URL(request.url);
		if (url.pathname === "/api/xh-check") return new Response(env.XH ? "xh-ok" : "no");
		const m = url.pathname.match(ROUTE);
		const isSession = m && m[2] && env.XH && !url.pathname.startsWith("/api/")
			&& (request.method === "GET" || request.method === "POST")
			&& (request.headers.get("Upgrade") || "").toLowerCase() !== "websocket";
		if (isSession) return env.XH.get(env.XH.idFromName(m[2])).fetch(request);
		return panel.fetch(request, env, ctx);
	},
};
