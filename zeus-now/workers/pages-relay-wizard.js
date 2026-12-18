// ============================================================================
//  رله پیجز (Pages Relay Wizard) - نسخهٔ ارتقایافته
//  این فایل رو توی  Workers & Pages > Create > Hello World > Edit code  بچسبون و Deploy بزن.
//
//  کارها:
//   - اسکن اکانت: همهٔ Workerها و Pagesها با مشخصاتشون (آدرس، تاریخ‌ها، Bindings، دامنه‌ها، Placement …)
//   - ویرایش: کد هر Worker (Bindingها و Secretها حفظ می‌شن) یا هر پروژهٔ Pages رو بخون/ویرایش/دیپلوی کن
//   - دیپلوی رله: پروژهٔ Pages که هر درخواست (HTTP و WebSocket) رو به آدرس Worker می‌فرسته
//   - دیپلوی جدید با کد دلخواه (Worker یا Pages)
//  هیچ Secret یا ذخیره‌سازی لازم نیست؛ توکن جایی نگه‌داری نمی‌شه.
// ============================================================================

const CF_API = 'https://api.cloudflare.com/client/v4';

/* ===========================================================================
   Pages Relay module  (رله پیجز)
   - scan: every Worker + Pages project of the account with its specs
   - edit: read / edit / re-deploy any Worker (bindings & secrets are kept) or Pages project
   - deploy: new relay (Pages project whose _worker.js forwards everything to a Worker address)
   Routes (BASE = '' standalone, '/relay' inside the wizard):
     BASE/api/scan  BASE/api/inspect  BASE/api/code  BASE/api/save  BASE/api/deploy
   =========================================================================== */
const RL_CODE = "// ورکر رله: هر درخواستی که بهش بیاد (HTTP و WebSocket) با همون مسیر و کوئری به آدرس مقصد فرستاده می‌شه.\n// آدرس مقصد رو یا همین‌جا عوض کن، یا تو تنظیمات ورکر یه متغیر (Variable) به اسم TARGET بذار.\nconst DEFAULT_TARGET = \"__TARGET__\";\n\nexport default {\n\tasync fetch(request, env) {\n\t\tconst target = String(env.TARGET || DEFAULT_TARGET).trim().replace(/^https?:\\/\\//, \"\").replace(/\\/.*$/, \"\");\n\t\tconst url = new URL(request.url);\n\t\turl.protocol = \"https:\";\n\t\turl.hostname = target;\n\t\turl.port = \"\";\n\t\ttry {\n\t\t\t// درخواست رو بدون دست‌زدن به متد/هدرها/بدنه (و آپگرید WebSocket) عیناً می‌فرسته\n\t\t\treturn await fetch(new Request(url.toString(), request));\n\t\t} catch (e) {\n\t\t\treturn new Response(\"Bad Gateway\", { status: 502 });\n\t\t}\n\t},\n};\n";
const RL_HTML = "<!doctype html>\n<html lang=\"fa\" dir=\"rtl\">\n<head>\n<meta charset=\"UTF-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0\">\n<title>رله پیجز</title>\n<link rel=\"icon\" href=\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='14' fill='%233b82f6'/%3E%3Cpath d='M14 24h30M36 14l10 10-10 10M50 42H20M28 32l-10 10 10 10' fill='none' stroke='white' stroke-width='5' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E\">\n<link rel=\"preconnect\" href=\"https://fonts.googleapis.com\">\n<link rel=\"preconnect\" href=\"https://fonts.gstatic.com\" crossorigin>\n<link href=\"https://fonts.googleapis.com/css2?family=Vazirmatn:wght@400;500;700&display=swap\" rel=\"stylesheet\">\n<style>\n:root {\n    --bg: linear-gradient(90deg, #000328, #00458E);\n    --card: rgba(15, 23, 42, .55);\n    --card-solid: #0b1226;\n    --input: rgba(2, 6, 23, .55);\n    --line: #334155;\n    --text: #f1f5f9;\n    --text-2: #a8b6cc;\n    --muted: #7d8da6;\n    --brand: #3b82f6;\n    --brand-hi: #60a5fa;\n    --ok: #4ade80;\n    --bad: #f87171;\n    --warn: #fbbf24;\n    --cf: #f6a04d;\n    --arvan: #34d399;\n    --r-card: 1.25rem;\n    --r-ui: .75rem;\n    --font: \"Vazirmatn\", \"Vazir\", Tahoma, system-ui, sans-serif;\n    --mono: ui-monospace, \"SFMono-Regular\", Menlo, Consolas, monospace;\n}\n* { box-sizing: border-box; margin: 0; padding: 0; }\nhtml { -webkit-text-size-adjust: 100%; }\nbody {\n    min-height: 100vh; font-family: var(--font); color: var(--text);\n    background: var(--bg) fixed; line-height: 1.8; font-size: 15px;\n}\nbutton { font: inherit; color: inherit; cursor: pointer; }\n:focus-visible { outline: 2px solid var(--brand-hi); outline-offset: 2px; }\n.container { max-width: 640px; margin: 0 auto; padding: 18px 14px 48px; }\n\n/* ---------- top bar ---------- */\n.top { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 6px 2px 18px; }\n.brand { display: flex; align-items: center; gap: 10px; }\n.brand svg { width: 38px; height: 38px; flex: none; }\n.brand h1 { font-size: 1.35rem; font-weight: 700; line-height: 1.2; }\n.brand p { font-size: .8rem; color: var(--text-2); }\n.help-btn {\n    display: inline-flex; align-items: center; gap: 8px; padding: 8px 16px; border-radius: 999px;\n    background: rgba(59, 130, 246, .16); border: 1px solid rgba(96, 165, 250, .55); font-weight: 500;\n    transition: background .2s, transform .1s;\n}\n.help-btn:hover { background: rgba(59, 130, 246, .3); }\n.help-btn:active { transform: scale(.97); }\n.help-btn svg { width: 18px; height: 18px; }\n\n/* ---------- cards ---------- */\n.card {\n    background: var(--card); border: 1px solid rgba(51, 65, 85, .7); border-radius: var(--r-card);\n    padding: 20px; margin-bottom: 14px; backdrop-filter: blur(6px);\n    box-shadow: 0 20px 40px -20px rgba(0, 3, 40, .6);\n}\n.card h2 { font-size: 1.02rem; font-weight: 700; margin-bottom: 4px; }\n.card .sub { color: var(--text-2); font-size: .88rem; margin-bottom: 14px; }\n.card.locked { opacity: .45; pointer-events: none; filter: saturate(.6); }\nlabel.lbl { display: block; font-size: .85rem; color: var(--text-2); margin: 12px 0 6px; }\n.field {\n    width: 100%; background: var(--input); border: 1px solid var(--line); border-radius: var(--r-ui);\n    color: var(--text); padding: 11px 14px; font: inherit; font-size: .95rem; transition: border-color .2s, box-shadow .2s;\n}\n.field.ltr { direction: ltr; text-align: left; font-family: var(--mono); font-size: .85rem; }\n.field::placeholder { color: var(--muted); }\n.field:focus { outline: none; border-color: var(--brand); box-shadow: 0 0 0 3px rgba(59, 130, 246, .35); }\nselect.field { appearance: none; background-image: linear-gradient(45deg, transparent 50%, var(--text-2) 50%), linear-gradient(135deg, var(--text-2) 50%, transparent 50%); background-position: 16px 55%, 21px 55%; background-size: 5px 5px; background-repeat: no-repeat; padding-left: 36px; }\n.row { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }\n.link { color: var(--brand-hi); text-decoration: none; font-size: .85rem; }\n.link:hover { text-decoration: underline; }\n.btn {\n    display: inline-flex; align-items: center; justify-content: center; gap: 8px; min-height: 44px; padding: 10px 20px;\n    border-radius: var(--r-ui); border: 1px solid transparent; background: var(--brand); color: #fff; font-weight: 700;\n    transition: background .2s, transform .1s, opacity .2s; text-decoration: none; cursor: pointer;\n}\n.btn:hover { background: #2f6fdc; }\n.btn:active { transform: scale(.98); }\n.btn[disabled] { opacity: .55; cursor: wait; }\n.btn.block { width: 100%; margin-top: 14px; }\n.btn.ghost { background: transparent; border-color: var(--line); color: var(--text); font-weight: 500; }\n.btn.ghost:hover { background: rgba(148, 163, 184, .12); }\n.spin { width: 16px; height: 16px; border-radius: 50%; border: 2px solid rgba(255, 255, 255, .35); border-top-color: #fff; animation: sp .7s linear infinite; }\n@keyframes sp { to { transform: rotate(360deg); } }\n\n/* ---------- scan result ---------- */\n.acct { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 10px 12px; border-radius: var(--r-ui); background: rgba(74, 222, 128, .09); border: 1px solid rgba(74, 222, 128, .35); margin-bottom: 4px; font-size: .88rem; }\n.acct b { direction: ltr; unicode-bidi: plaintext; word-break: break-all; }\n.dot { width: 9px; height: 9px; border-radius: 50%; background: var(--ok); flex: none; }\n.chips { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 4px; }\n.chip { direction: ltr; font-family: var(--mono); font-size: .78rem; padding: 6px 12px; border-radius: 999px; background: var(--input); border: 1px solid var(--line); transition: border-color .2s, background .2s; }\n.chip:hover { border-color: var(--brand-hi); }\n.chip.on { background: rgba(59, 130, 246, .25); border-color: var(--brand-hi); }\n.hint { font-size: .8rem; color: var(--muted); margin-top: 6px; }\n.seg { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; padding: 4px; background: var(--input); border: 1px solid var(--line); border-radius: var(--r-ui); }\n.seg label { position: relative; display: grid; place-items: center; text-align: center; padding: 8px 6px; line-height: 1.5; border-radius: 9px; cursor: pointer; font-size: .9rem; color: var(--text-2); transition: background .2s, color .2s; }\n.seg input { position: absolute; opacity: 0; inset: 0; cursor: pointer; }\n.seg label:has(input:checked) { background: var(--brand); color: #fff; font-weight: 500; }\n.seg label:has(input:focus-visible) { outline: 2px solid var(--brand-hi); outline-offset: 2px; }\n.seg label:has(input:disabled) { opacity: .4; cursor: not-allowed; }\n\n/* ---------- terminal + result ---------- */\n.term { margin-top: 14px; background: #020617; border: 1px solid var(--line); border-radius: var(--r-ui); padding: 12px 14px; font-size: .84rem; max-height: 220px; overflow-y: auto; }\n.term div { padding: 1px 0; overflow-wrap: anywhere; }\n.term .info { color: #93c5fd; } .term .success { color: var(--ok); } .term .warn { color: var(--warn); } .term .error { color: var(--bad); }\n.result { border-color: rgba(74, 222, 128, .5); }\n.url-box { display: flex; align-items: center; gap: 8px; background: var(--input); border: 1px solid var(--line); border-radius: var(--r-ui); padding: 8px 8px 8px 12px; margin: 8px 0; }\n.url-box code { flex: 1; direction: ltr; text-align: left; font-family: var(--mono); font-size: .75rem; overflow-wrap: anywhere; }\n.mini { min-height: 34px; padding: 4px 12px; font-size: .8rem; border-radius: 9px; background: rgba(148, 163, 184, .14); border: 1px solid var(--line); }\n.mini:hover { background: rgba(148, 163, 184, .25); }\n\n/* ---------- help modal ---------- */\n.modal { position: fixed; inset: 0; z-index: 50; display: flex; align-items: center; justify-content: center; padding: 14px; background: rgba(2, 6, 23, .78); backdrop-filter: blur(4px); }\n.modal[hidden] { display: none; }\n.sheet { width: 100%; max-width: 620px; height: min(720px, 100%); display: flex; flex-direction: column; background: var(--card-solid); border: 1px solid #3a4a66; border-radius: 1.4rem; box-shadow: 0 30px 80px rgba(0, 0, 0, .6); overflow: hidden; }\n.sheet-top { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 14px 18px 10px; }\n.sheet-top .count { font-size: .85rem; color: var(--text-2); }\n.x { width: 38px; height: 38px; border-radius: 50%; border: 1px solid var(--line); background: transparent; font-size: 1.1rem; line-height: 1; transition: background .2s; }\n.x:hover { background: rgba(248, 113, 113, .2); border-color: var(--bad); }\n.bar { display: flex; gap: 4px; padding: 0 18px 12px; }\n.bar button { flex: 1; height: 6px; border: 0; border-radius: 3px; background: #26334d; padding: 0; transition: background .2s; }\n.bar button.done { background: #2b5bb0; }\n.bar button.cur { background: var(--brand-hi); }\n.bar button { position: relative; } .bar button::after { content: \"\"; position: absolute; inset: -10px 0; }\n.sheet-body { flex: 1; overflow-y: auto; padding: 4px 18px 18px; scroll-behavior: smooth; }\n.sheet-body:focus { outline: none; }\n.tag { display: inline-flex; align-items: center; gap: 7px; font-size: .78rem; font-weight: 500; padding: 3px 12px; border-radius: 999px; border: 1px solid; }\n.tag i { width: 7px; height: 7px; border-radius: 50%; background: currentColor; }\n.t-cf { color: var(--cf); border-color: rgba(246, 160, 77, .5); background: rgba(246, 160, 77, .1); }\n.t-ar { color: var(--arvan); border-color: rgba(52, 211, 153, .5); background: rgba(52, 211, 153, .1); }\n.t-wz { color: var(--brand-hi); border-color: rgba(96, 165, 250, .5); background: rgba(96, 165, 250, .1); }\n.t-ts { color: #c4b5fd; border-color: rgba(196, 181, 253, .5); background: rgba(196, 181, 253, .1); }\n.t-bad { color: var(--bad); border-color: rgba(248, 113, 113, .5); background: rgba(248, 113, 113, .1); }\n.sheet-body h3 { font-size: 1.25rem; line-height: 1.5; margin: 12px 0 6px; }\n.sheet-body p { color: #d3dcea; margin: 8px 0; }\n.sheet-body p.lead { color: var(--text); font-size: 1rem; }\n.sheet-body ol { margin: 10px 0; padding-inline-start: 0; list-style: none; counter-reset: s; }\n.sheet-body ol li { counter-increment: s; position: relative; padding: 8px 40px 8px 0; color: #d3dcea; }\n.sheet-body ol li::before { content: counter(s, persian); position: absolute; right: 0; top: 9px; width: 28px; height: 28px; border-radius: 50%; display: grid; place-items: center; font-size: .82rem; background: #1c2b4a; border: 1px solid #365082; color: var(--brand-hi); }\n.sheet-body b { color: #fff; font-weight: 700; }\n.sheet-body ul { margin: 8px 0; padding-inline-start: 20px; color: #d3dcea; }\n.sheet-body li + li { margin-top: 2px; }\n.ltr { direction: ltr; unicode-bidi: isolate; display: inline-block; font-family: var(--mono); font-size: .84em; background: rgba(148, 163, 184, .14); padding: 0 7px; border-radius: 6px; }\n.kv { margin: 12px 0; border: 1px solid #2c3a57; border-radius: var(--r-ui); overflow: hidden; }\n.kv div { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 9px 14px; font-size: .9rem; }\n.kv div + div { border-top: 1px solid #25324d; }\n.kv div:nth-child(odd) { background: rgba(148, 163, 184, .05); }\n.kv span { color: var(--text-2); }\n.kv b { direction: ltr; unicode-bidi: plaintext; text-align: left; font-family: var(--mono); font-size: .82rem; word-break: break-all; }\n.kv b.fa { direction: rtl; font-family: var(--font); font-size: .9rem; }\n.kv b.on::before, .kv b.off::before { content: \"\"; display: inline-block; width: 8px; height: 8px; border-radius: 50%; margin-inline-end: 7px; }\n.kv b.on { color: var(--ok); } .kv b.on::before { background: var(--ok); }\n.kv b.off { color: var(--muted); } .kv b.off::before { background: var(--muted); }\n.code { position: relative; margin: 10px 0; direction: ltr; background: #020617; border: 1px solid #2c3a57; border-radius: var(--r-ui); padding: 12px 14px 12px 14px; font-family: var(--mono); font-size: .78rem; overflow-x: auto; white-space: pre; color: #bfdbfe; text-align: left; }\n.code .mini { position: sticky; float: right; margin: -2px -4px 0 8px; min-height: 28px; padding: 2px 10px; font-family: var(--font); }\n.note { margin: 12px 0; padding: 10px 14px; border-radius: var(--r-ui); font-size: .9rem; border: 1px solid; }\n.note.warn { background: rgba(251, 191, 36, .08); border-color: rgba(251, 191, 36, .4); color: #fde7a1; }\n.note.tip { background: rgba(96, 165, 250, .08); border-color: rgba(96, 165, 250, .4); color: #cfe3ff; }\n.flow { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 6px; margin: 14px 0; font-size: .8rem; }\n.flow span { padding: 6px 12px; border-radius: 10px; border: 1px solid #365082; background: #14213d; font-family: var(--font); }\n.flow span.arv { border-color: rgba(52, 211, 153, .55); } .flow span.cfp { border-color: rgba(246, 160, 77, .55); }\n.flow em { font-style: normal; color: var(--muted); }\ndl.err { margin: 10px 0; }\ndl.err dt { margin-top: 12px; font-weight: 700; color: #fff; display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }\ndl.err dd { margin: 3px 0 0; color: #cfd9e8; }\n.sheet-nav { display: flex; justify-content: space-between; gap: 10px; padding: 12px 18px 16px; border-top: 1px solid #25324d; }\n.sheet-nav .btn { min-width: 112px; }\n.sheet-nav .btn[disabled] { opacity: .35; cursor: default; }\n@media (max-width: 520px) { .container { padding-inline: 10px; } .sheet { border-radius: 1.1rem; } .modal { padding: 8px; } .brand p { display: none; } }\n@media (prefers-reduced-motion: reduce) { * { transition: none !important; animation: none !important; scroll-behavior: auto !important; } }\n\n/* ---------- account list (workers + pages) ---------- */\n.btn.sm { min-height: 36px; padding: 6px 14px; font-size: .85rem; }\n.tools { display: flex; gap: 8px; flex-wrap: wrap; margin: 10px 0; align-items: center; }\n.tools .field { flex: 1 1 150px; width: auto; padding: 8px 12px; }\n.kseg { display: flex; gap: 4px; padding: 3px; background: var(--input); border: 1px solid var(--line); border-radius: var(--r-ui); }\n.kseg button { border: 0; background: transparent; padding: 5px 12px; border-radius: 9px; font-size: .84rem; color: var(--text-2); transition: background .2s, color .2s; }\n.kseg button.on { background: var(--brand); color: #fff; font-weight: 500; }\n.sum { display: flex; gap: 8px; flex-wrap: wrap; margin: 2px 0 6px; font-size: .84rem; color: var(--text-2); }\n.sum b { color: var(--text); }\n.prog { margin-top: 8px; font-size: .78rem; color: var(--muted); }\n.prog .bar2 { height: 5px; background: #26334d; border-radius: 3px; overflow: hidden; margin-bottom: 4px; }\n.prog .bar2 > div { height: 100%; width: 0; background: var(--brand-hi); transition: width .2s; }\n.items { display: flex; flex-direction: column; gap: 8px; margin-top: 12px; }\n.empty { text-align: center; color: var(--muted); font-size: .88rem; padding: 18px 6px; }\ndetails.item { background: var(--input); border: 1px solid var(--line); border-radius: var(--r-ui); transition: border-color .2s; }\ndetails.item[open] { border-color: var(--brand-hi); }\ndetails.item > summary { list-style: none; cursor: pointer; display: flex; align-items: center; gap: 8px; padding: 10px 12px; flex-wrap: wrap; }\ndetails.item > summary::-webkit-details-marker { display: none; }\ndetails.item > summary::after { content: \"▾\"; margin-inline-start: auto; color: var(--muted); transition: transform .2s; }\ndetails.item[open] > summary::after { transform: rotate(180deg); }\n.item-name { direction: ltr; unicode-bidi: plaintext; font-family: var(--mono); font-size: .84rem; font-weight: 600; word-break: break-all; text-align: left; }\n.badge { font-size: .72rem; padding: 0 9px; border-radius: 999px; border: 1px solid; line-height: 1.7; white-space: nowrap; }\n.b-w { color: var(--cf); border-color: rgba(246, 160, 77, .5); background: rgba(246, 160, 77, .1); }\n.b-p { color: var(--brand-hi); border-color: rgba(96, 165, 250, .5); background: rgba(96, 165, 250, .1); }\n.b-r { color: var(--ok); border-color: rgba(74, 222, 128, .5); background: rgba(74, 222, 128, .1); }\n.item-body { padding: 0 12px 12px; }\ndl.specs { display: grid; grid-template-columns: max-content 1fr; gap: 5px 14px; font-size: .82rem; margin: 6px 0 10px; }\ndl.specs dt { color: var(--text-2); }\ndl.specs dd { direction: ltr; unicode-bidi: plaintext; text-align: left; word-break: break-all; font-family: var(--mono); font-size: .76rem; min-width: 0; }\ndl.specs dd.fa { direction: rtl; text-align: right; font-family: var(--font); font-size: .82rem; }\ndl.specs dd .pill { display: inline-block; margin: 1px 3px 1px 0; padding: 0 8px; border-radius: 999px; background: rgba(148, 163, 184, .14); border: 1px solid #2c3a57; }\n.acts { display: flex; gap: 6px; flex-wrap: wrap; }\n.chip i { font-style: normal; font-family: var(--font); font-size: .66rem; margin-inline-end: 6px; padding: 0 6px; border-radius: 6px; }\n.chip.cw i { color: var(--cf); background: rgba(246, 160, 77, .14); }\n.chip.cp i { color: var(--brand-hi); background: rgba(96, 165, 250, .14); }\n\n/* ---------- code editor ---------- */\n.sheet.ed { max-width: 880px; height: min(860px, 100%); }\n.ed-body { flex: 1; display: flex; flex-direction: column; gap: 10px; padding: 4px 18px 10px; min-height: 0; overflow-y: auto; }\n.code-area { width: 100%; flex: 1; min-height: 280px; direction: ltr; text-align: left; background: #020617; color: #bfdbfe; border: 1px solid #2c3a57; border-radius: var(--r-ui); padding: 12px 14px; font-family: var(--mono); font-size: .78rem; line-height: 1.55; resize: none; white-space: pre; overflow: auto; tab-size: 2; }\n.code-area:focus { outline: none; border-color: var(--brand); box-shadow: 0 0 0 3px rgba(59, 130, 246, .3); }\n.code-area[readonly] { opacity: .75; }\n.ed-tools { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }\n.ed-tools .field { flex: 1 1 170px; width: auto; padding: 7px 12px; }\n.ed-new { display: flex; gap: 8px; flex-wrap: wrap; }\n.ed-new .field { flex: 1 1 140px; width: auto; padding: 8px 12px; }\n.ed-note { margin: 0; padding: 8px 12px; border-radius: var(--r-ui); font-size: .84rem; background: rgba(251, 191, 36, .08); border: 1px solid rgba(251, 191, 36, .4); color: #fde7a1; }\n.ed-body .term { margin-top: 0; max-height: 130px; }\n.ed-foot { display: flex; justify-content: space-between; gap: 10px; padding: 12px 18px 16px; border-top: 1px solid #25324d; }\n[hidden] { display: none !important; }\n@media (max-width: 520px) { dl.specs { gap: 5px 10px; } .ed-body, .ed-foot { padding-inline: 12px; } }\n</style>\n</head>\n<body>\n<div class=\"container\">\n\n    <header class=\"top\">\n        <div class=\"brand\">\n            <svg viewBox=\"0 0 64 64\" aria-hidden=\"true\"><rect width=\"64\" height=\"64\" rx=\"14\" fill=\"#3b82f6\"/><path d=\"M14 24h30M36 14l10 10-10 10M50 42H20M28 32l-10 10 10 10\" fill=\"none\" stroke=\"#fff\" stroke-width=\"5\" stroke-linecap=\"round\" stroke-linejoin=\"round\"/></svg>\n            <div><h1>رله پیجز</h1><p>اسکن، ویرایش و دیپلوی Worker و Pages</p></div>\n        </div>\n        <button type=\"button\" class=\"help-btn\" id=\"helpBtn\" aria-haspopup=\"dialog\">\n            <svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><circle cx=\"12\" cy=\"12\" r=\"9\"/><path d=\"M9.5 9.2a2.6 2.6 0 0 1 5 1c0 1.7-2.5 2.2-2.5 3.8M12 17.3h.01\"/></svg>\n            راهنما\n        </button>\n    </header>\n\n    <section class=\"card\" id=\"cardToken\">\n        <h2>۱. توکن را بده و اکانت را اسکن کن</h2>\n        <p class=\"sub\">توکن فقط در همین درخواست‌ها استفاده می‌شود و جایی ذخیره نمی‌شود.</p>\n        <div id=\"tokenGroup\">\n            <label class=\"lbl\" for=\"token\">توکن API کلادفلر</label>\n            <input class=\"field ltr\" id=\"token\" type=\"password\" autocomplete=\"off\" spellcheck=\"false\" placeholder=\"API Token\">\n            <div class=\"row\" style=\"margin-top:10px\">\n                <a class=\"link\" id=\"tokenLink\" href=\"#\" target=\"_blank\" rel=\"noopener noreferrer\">ساخت توکن با مجوزهای لازم</a>\n            </div>\n        </div>\n        <p class=\"hint\" id=\"privHint\" hidden>لینک خصوصی فعال است؛ نیازی به وارد کردن توکن نیست.</p>\n        <button class=\"btn block\" id=\"scanBtn\" type=\"button\">اسکن اکانت</button>\n        <p class=\"hint\" id=\"scanMsg\" role=\"status\" style=\"color:var(--bad)\"></p>\n    </section>\n\n    <section class=\"card\" id=\"cardAccount\" hidden>\n        <h2>۲. Workerها و Pagesهای اکانت</h2>\n        <div class=\"acct\" id=\"acct\"><span class=\"dot\"></span><span>اکانت:</span> <b id=\"acctMail\"></b></div>\n        <div class=\"sum\" id=\"sum\"></div>\n        <div class=\"tools\">\n            <input class=\"field\" id=\"filter\" type=\"search\" autocomplete=\"off\" spellcheck=\"false\" placeholder=\"فیلتر بر اساس نام یا آدرس…\">\n            <div class=\"kseg\" id=\"kindSeg\" role=\"group\" aria-label=\"نوع\">\n                <button type=\"button\" data-k=\"all\" class=\"on\">همه</button>\n                <button type=\"button\" data-k=\"workers\">Worker</button>\n                <button type=\"button\" data-k=\"pages\">Pages</button>\n            </div>\n        </div>\n        <div class=\"row\">\n            <button type=\"button\" class=\"btn ghost sm\" id=\"newBtn\">＋ دیپلوی جدید با کد دلخواه</button>\n            <button type=\"button\" class=\"btn ghost sm\" id=\"rescanBtn\">↻ تازه‌سازی لیست</button>\n        </div>\n        <div class=\"prog\" id=\"detProg\" hidden><div class=\"bar2\"><div id=\"detBar\"></div></div><span id=\"detText\"></span></div>\n        <p class=\"hint\" id=\"listErr\" style=\"color:var(--warn)\" hidden></p>\n        <div class=\"items\" id=\"items\"></div>\n    </section>\n\n    <section class=\"card locked\" id=\"cardDeploy\" aria-disabled=\"true\">\n        <h2>۳. آدرس Worker اصلی و دیپلوی رله</h2>\n\n        <label class=\"lbl\" for=\"target\">آدرس Worker که رله باید به آن بفرستد</label>\n        <input class=\"field ltr\" id=\"target\" type=\"text\" autocomplete=\"off\" spellcheck=\"false\" placeholder=\"name.account.workers.dev\">\n        <div class=\"chips\" id=\"chips\"></div>\n        <p class=\"hint\" id=\"chipsHint\">آدرس را بدون <span class=\"ltr\">https://</span> و مسیر بنویس. اگر Workerها در لیست آمده‌اند، یکی را انتخاب کن.</p>\n\n        <label class=\"lbl\">پروژهٔ Pages</label>\n        <div class=\"seg\" role=\"radiogroup\" aria-label=\"نوع پروژه\">\n            <label><input type=\"radio\" name=\"mode\" value=\"new\" checked>پروژهٔ جدید</label>\n            <label><input type=\"radio\" name=\"mode\" value=\"update\" id=\"modeUpdate\">به‌روزرسانی پروژهٔ موجود</label>\n        </div>\n        <div id=\"projWrap\" hidden>\n            <label class=\"lbl\" for=\"project\">پروژه</label>\n            <select class=\"field ltr\" id=\"project\"></select>\n            <p class=\"hint\">کد این پروژه با رلهٔ جدید جایگزین می‌شود. دامنهٔ ثبت‌شده‌اش دست‌نخورده می‌ماند.</p>\n        </div>\n\n        <button class=\"btn block\" id=\"deployBtn\" type=\"button\">دیپلوی رله</button>\n        <div class=\"term\" id=\"term\" role=\"log\" aria-live=\"polite\" hidden></div>\n    </section>\n\n    <section class=\"card result\" id=\"cardResult\" hidden>\n        <h2>رله آماده است</h2>\n        <p class=\"sub\" style=\"margin-bottom:6px\">آدرس Pages (برای تست مستقیم، قبل از دامنهٔ خودت):</p>\n        <div class=\"url-box\"><code id=\"resUrl\"></code><button type=\"button\" class=\"mini\" data-copy-from=\"resUrl\">کپی</button></div>\n        <div class=\"row\" style=\"margin-top:12px\">\n            <a class=\"btn ghost\" id=\"resOpen\" target=\"_blank\" rel=\"noopener noreferrer\">باز کردن آدرس</a>\n            <button class=\"btn ghost\" id=\"resHelp\" type=\"button\">مرحلهٔ بعد: ثبت دامنه</button>\n        </div>\n    </section>\n</div>\n\n<div class=\"modal\" id=\"editor\" hidden role=\"dialog\" aria-modal=\"true\" aria-labelledby=\"eTitle\">\n    <div class=\"sheet ed\">\n        <div class=\"sheet-top\">\n            <span class=\"count\" id=\"eTitle\"></span>\n            <button type=\"button\" class=\"x\" id=\"eClose\" aria-label=\"بستن ویرایشگر\">✕</button>\n        </div>\n        <div class=\"ed-body\">\n            <div class=\"ed-new\" id=\"eNewRow\" hidden>\n                <select class=\"field\" id=\"eKind\" aria-label=\"نوع\">\n                    <option value=\"workers\">Worker</option>\n                    <option value=\"pages\">Pages (_worker.js)</option>\n                </select>\n                <input class=\"field ltr\" id=\"eName\" type=\"text\" autocomplete=\"off\" spellcheck=\"false\" placeholder=\"نام (انگلیسی کوچک، عدد و -)\">\n            </div>\n            <p class=\"ed-note\" id=\"eNote\" hidden></p>\n            <textarea class=\"code-area\" id=\"eCode\" spellcheck=\"false\" dir=\"ltr\" wrap=\"off\" aria-label=\"کد\"></textarea>\n            <div class=\"ed-tools\">\n                <input class=\"field ltr\" id=\"eTarget\" type=\"text\" autocomplete=\"off\" spellcheck=\"false\" placeholder=\"آدرس مقصد برای قالب رله\">\n                <button type=\"button\" class=\"btn ghost sm\" id=\"eTpl\">قالب رله</button>\n                <button type=\"button\" class=\"btn ghost sm\" id=\"eFile\">بارگذاری فایل .js</button>\n                <input type=\"file\" id=\"eFileIn\" accept=\".js,.mjs,.cjs,text/javascript\" hidden>\n                <span class=\"hint\" id=\"eInfo\"></span>\n            </div>\n            <div class=\"term\" id=\"eTerm\" hidden></div>\n        </div>\n        <div class=\"ed-foot\">\n            <button type=\"button\" class=\"btn ghost\" id=\"eCancel\">بستن</button>\n            <button type=\"button\" class=\"btn\" id=\"eSave\">ذخیره و دیپلوی</button>\n        </div>\n    </div>\n</div>\n\n<div class=\"modal\" id=\"help\" hidden role=\"dialog\" aria-modal=\"true\" aria-labelledby=\"hTitle\">\n    <div class=\"sheet\">\n        <div class=\"sheet-top\">\n            <span class=\"count\" id=\"hCount\"></span>\n            <button type=\"button\" class=\"x\" id=\"hClose\" aria-label=\"بستن راهنما\">✕</button>\n        </div>\n        <div class=\"bar\" id=\"hBar\" role=\"tablist\" aria-label=\"مراحل راهنما\"></div>\n        <div class=\"sheet-body\" id=\"hBody\" tabindex=\"-1\"></div>\n        <div class=\"sheet-nav\">\n            <button type=\"button\" class=\"btn ghost\" id=\"hPrev\">→ قبلی</button>\n            <button type=\"button\" class=\"btn\" id=\"hNext\">بعدی ←</button>\n        </div>\n    </div>\n</div>\n\n<script>\nconst $ = id => document.getElementById(id);\nconst fa = n => String(n).replace(/\\d/g, d => '۰۱۲۳۴۵۶۷۸۹'[d]);\nconst esc = s => String(s ?? '').replace(/[&<>\"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;', \"'\": '&#39;' }[c]));\nconst API = '%%API%%';                      // '' standalone, '/relay' inside the wizard\nconst QS = location.search;                 // keeps ?key=…&user=… of a private link\nconst PRIVATE = /[?&]key=/.test(QS) && /[?&]user=/.test(QS);\nconst KIND = { workers: 'Worker', pages: 'Pages' };\nconst getToken = () => PRIVATE ? '' : $('token').value.trim();\n\n/* =================== token link =================== */\n(function () {\n    const perms = [{ key: 'page', type: 'edit' }, { key: 'workers_scripts', type: 'edit' }, { key: 'account_settings', type: 'read' }];\n    const mk = () => 'relay-' + Math.random().toString(36).slice(2, 10);\n    const a = $('tokenLink');\n    const set = () => { a.href = 'https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=' + encodeURIComponent(JSON.stringify(perms)) + '&accountId=*&zoneId=all&name=' + mk(); };\n    set();\n    a.addEventListener('click', set);\n    if (PRIVATE) { $('tokenGroup').hidden = true; $('privHint').hidden = false; }\n})();\n\n/* token shared with the wizard when this page is shown inside it */\nif (window.parent !== window) {\n    $('token').addEventListener('input', () => parent.postMessage({ type: 'zw-token', token: $('token').value }, location.origin));\n    addEventListener('message', e => {\n        if (e.origin !== location.origin || e.source !== parent) return;\n        const d = e.data;\n        if (d && d.type === 'zw-token' && typeof d.token === 'string' && d.token && !$('token').value) $('token').value = d.token;\n    });\n}\n\n/* =================== api helpers =================== */\nasync function postJson(path, body) {\n    const res = await fetch(API + path + QS, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });\n    let data;\n    try { data = await res.json(); } catch { throw new Error('پاسخ نامعتبر از سرور'); }\n    if (!data.success) throw new Error(data.error || 'خطای نامشخص');\n    return data;\n}\nfunction setBusy(btn, busy, label) {\n    btn.disabled = busy;\n    btn.innerHTML = busy ? '<span class=\"spin\"></span>' + label : label;\n}\nfunction logTo(term) {\n    return (type, text) => { const d = document.createElement('div'); d.className = type; d.textContent = text; term.appendChild(d); term.scrollTop = term.scrollHeight; };\n}\nfunction fmtDate(iso) {\n    if (!iso) return '—';\n    try { return new Date(iso).toLocaleString('fa-IR', { dateStyle: 'medium', timeStyle: 'short' }); } catch { return iso; }\n}\nfunction lockBody(on) { document.body.style.overflow = on ? 'hidden' : ''; }\n\n/* =================== scan =================== */\nlet scanned = null, details = {}, detRun = 0, filterKind = 'all';\nconst openKeys = new Set();\n\nasync function doScan(silent) {\n    const msg = $('scanMsg');\n    msg.textContent = '';\n    const token = getToken();\n    if (!PRIVATE && !token) { msg.textContent = 'اول توکن را وارد کن.'; return; }\n    if (!silent) setBusy($('scanBtn'), true, 'در حال اسکن…');\n    $('rescanBtn').disabled = true;\n    try {\n        scanned = await postJson('/api/scan', { token });\n        if (!silent) details = {};\n        renderAll(!silent);\n        loadDetails();\n    } catch (e) {\n        msg.textContent = e.message;\n    } finally {\n        if (!silent) setBusy($('scanBtn'), false, 'اسکن دوباره');\n        $('rescanBtn').disabled = false;\n    }\n}\n$('scanBtn').addEventListener('click', () => doScan(false));\n$('rescanBtn').addEventListener('click', () => doScan(true));\n\nfunction allItems() {\n    if (!scanned) return [];\n    return [\n        ...scanned.workers.map(x => ({ ...x, kind: 'workers', key: 'workers:' + x.name })),\n        ...scanned.pages.map(x => ({ ...x, kind: 'pages', host: x.subdomain, key: 'pages:' + x.name }))\n    ];\n}\n\nfunction renderAll(scroll) {\n    const s = scanned;\n    $('cardAccount').hidden = false;\n    $('cardDeploy').classList.remove('locked');\n    $('cardDeploy').removeAttribute('aria-disabled');\n    $('acctMail').textContent = s.account.email || s.account.id;\n    $('sum').innerHTML = `<span>Worker: <b>${fa(s.workers.length)}</b></span><span>Pages: <b>${fa(s.pages.length)}</b></span>` +\n        (s.devSub ? `<span class=\"ltr\">${esc(s.devSub)}</span>` : '');\n    const errs = [s.workersError && 'Workerها خوانده نشد: ' + s.workersError, s.pagesError && 'Pagesها خوانده نشد: ' + s.pagesError].filter(Boolean);\n    $('listErr').hidden = !errs.length; $('listErr').textContent = errs.join(' — ');\n    renderChips();\n    renderProjects();\n    renderList();\n    if (scroll) $('cardAccount').scrollIntoView({ behavior: 'smooth', block: 'start' });\n}\n\n/* ---- every address the wizard knows, as target choices ---- */\nfunction renderChips() {\n    const chips = $('chips');\n    chips.textContent = '';\n    const seen = new Set();\n    const add = (label, host, cls) => {\n        if (!host || seen.has(cls + host)) return;\n        seen.add(cls + host);\n        const b = document.createElement('button');\n        b.type = 'button'; b.className = 'chip ' + cls; b.dataset.host = host; b.title = host;\n        b.innerHTML = `<i>${cls === 'cw' ? 'Worker' : 'Pages'}</i>`;\n        b.append(document.createTextNode(label));\n        b.addEventListener('click', () => { $('target').value = host; syncChips(); });\n        chips.appendChild(b);\n    };\n    for (const w of scanned.workers) {\n        if (w.host) add(w.name, w.host, 'cw');\n        else { /* no workers.dev subdomain: shown only as a name */ }\n    }\n    for (const p of scanned.pages) {\n        add(p.name, p.subdomain, 'cp');\n        for (const d of p.domains || []) if (d !== p.subdomain) add(d, d, 'cp');\n    }\n    const hint = $('chipsHint');\n    if (chips.children.length) hint.textContent = 'یکی از Worker یا Pagesهای اکانت را انتخاب کن یا آدرس را خودت بنویس.';\n    else hint.textContent = scanned.workersError ? 'Workerها خوانده نشد (' + scanned.workersError + '). آدرس را خودت بنویس.' : 'Worker پیدا نشد. آدرس را خودت بنویس.';\n    if (scanned.devSub && !scanned.workers.length) $('target').placeholder = 'name.' + scanned.devSub;\n    syncChips();\n}\nfunction syncChips() {\n    const v = $('target').value.trim().toLowerCase();\n    [...$('chips').children].forEach(c => c.classList.toggle('on', c.dataset.host === v));\n}\n$('target').addEventListener('input', syncChips);\n\nfunction renderProjects() {\n    const sel = $('project');\n    const keep = sel.value;\n    sel.textContent = '';\n    const pages = [...scanned.pages].sort((a, b) => Number(b.relay) - Number(a.relay));\n    for (const p of pages) {\n        const o = document.createElement('option');\n        o.value = p.name;\n        o.textContent = p.name + (p.relay ? '  (relay)' : '') + (p.domains && p.domains.length > 1 ? '  (' + p.domains.length + ' domains)' : '');\n        sel.appendChild(o);\n    }\n    if (keep && [...sel.options].some(o => o.value === keep)) sel.value = keep;\n    $('modeUpdate').disabled = !scanned.pages.length;\n    if (!scanned.pages.length) { document.querySelector('input[name=mode][value=new]').checked = true; toggleMode(); }\n}\nfunction toggleMode() { $('projWrap').hidden = document.querySelector('input[name=mode]:checked').value !== 'update'; }\ndocument.querySelectorAll('input[name=mode]').forEach(r => r.addEventListener('change', toggleMode));\n\n/* ---- the list ---- */\nconst dd = (k, v, cls) => `<dt>${k}</dt><dd class=\"${cls || ''}\">${v}</dd>`;\nconst pills = list => list.length ? list.map(x => `<span class=\"pill\">${esc(x)}</span>`).join('') : '—';\nconst link = h => `<a class=\"link\" href=\"https://${esc(h)}/\" target=\"_blank\" rel=\"noopener noreferrer\">${esc(h)}</a>`;\n\nfunction specsHtml(it) {\n    const r = [];\n    if (it.kind === 'workers') {\n        const d = details[it.name];\n        r.push(dd('آدرس', it.host ? link(it.host) : 'ساب‌دامنهٔ workers.dev خوانده نشد', it.host ? '' : 'fa'));\n        r.push(dd('ساخته‌شده', esc(fmtDate(it.created)), 'fa'));\n        r.push(dd('آخرین تغییر', esc(fmtDate(it.modified)), 'fa'));\n        r.push(dd('Handlers', pills(it.handlers || [])));\n        r.push(dd('Compatibility', esc((d?.compat || it.compat || '—')) + (d?.flags?.length ? ' · ' + d.flags.map(esc).join(', ') : '')));\n        r.push(dd('Placement', esc(d ? (d.placement || 'default') : (it.placement || 'default'))));\n        if (!d) r.push(dd('Bindings', 'در حال خواندن…', 'fa'));\n        else if (d.error) r.push(dd('Bindings', 'خوانده نشد: ' + esc(d.error), 'fa'));\n        else {\n            r.push(dd('Bindings', d.bindingsKnown ? pills(d.bindings.map(b => b.type + ': ' + b.name)) : 'خوانده نشد', d.bindingsKnown ? '' : 'fa'));\n            r.push(dd('workers.dev', d.subdomain === null ? '—' : d.subdomain ? 'فعال' : 'غیرفعال', 'fa'));\n            if (d.observability !== null) r.push(dd('Observability', d.observability ? 'روشن' : 'خاموش', 'fa'));\n        }\n    } else {\n        r.push(dd('آدرس Pages', link(it.subdomain)));\n        const extra = (it.domains || []).filter(x => x !== it.subdomain);\n        r.push(dd('دامنه‌ها', extra.length ? extra.map(link).join('<br>') : '—'));\n        if (it.target) r.push(dd('مقصد رله', link(it.target)));\n        r.push(dd('شاخهٔ تولید', esc(it.branch || '—')));\n        r.push(dd('ساخته‌شده', esc(fmtDate(it.created)), 'fa'));\n        r.push(dd('آخرین دیپلوی', esc(fmtDate(it.modified)) + (it.latestUrl ? ` · <a class=\"link\" href=\"${esc(it.latestUrl)}\" target=\"_blank\" rel=\"noopener noreferrer\">↗</a>` : ''), 'fa'));\n        r.push(dd('Compatibility', esc(it.compat || '—') + (it.flags && it.flags.length ? ' · ' + it.flags.map(esc).join(', ') : '')));\n        r.push(dd('Placement', esc(it.placement || 'default')));\n        r.push(dd('Env vars', pills(it.envKeys || [])));\n        r.push(dd('Bindings', pills((it.bindings || []).map(b => b.type + ': ' + b.name))));\n    }\n    return r.join('');\n}\nfunction actsHtml(it) {\n    const a = (act, label, cls) => `<button type=\"button\" class=\"btn ${cls || 'ghost'} sm\" data-act=\"${act}\" data-key=\"${esc(it.key)}\">${label}</button>`;\n    return a('edit', '✏️ ویرایش کد', '') + (it.kind === 'pages' && it.relay ? a('retarget', '🎯 تغییر مقصد رله') : '') +\n        a('use', '↳ انتخاب به‌عنوان مقصد') + a('copy', 'کپی آدرس') +\n        (it.host ? `<a class=\"btn ghost sm\" href=\"https://${esc(it.host)}/\" target=\"_blank\" rel=\"noopener noreferrer\">باز کردن</a>` : '');\n}\nfunction itemHtml(it) {\n    const badges = `<span class=\"badge ${it.kind === 'workers' ? 'b-w' : 'b-p'}\">${KIND[it.kind]}</span>` + (it.kind === 'pages' && it.relay ? '<span class=\"badge b-r\">رله</span>' : '');\n    return `<details class=\"item\" data-key=\"${esc(it.key)}\"${openKeys.has(it.key) ? ' open' : ''}><summary>${badges}<span class=\"item-name\">${esc(it.name)}</span></summary>` +\n        `<div class=\"item-body\"><dl class=\"specs\">${specsHtml(it)}</dl><div class=\"acts\">${actsHtml(it)}</div></div></details>`;\n}\nfunction renderList() {\n    const q = $('filter').value.trim().toLowerCase();\n    const items = allItems().filter(it =>\n        (filterKind === 'all' || it.kind === filterKind) &&\n        (!q || it.name.toLowerCase().includes(q) || (it.host || '').toLowerCase().includes(q) || (it.domains || []).some(d => d.toLowerCase().includes(q))));\n    $('items').innerHTML = items.length ? items.map(itemHtml).join('') : '<div class=\"empty\">موردی پیدا نشد.</div>';\n}\n$('filter').addEventListener('input', renderList);\n$('kindSeg').addEventListener('click', e => {\n    const b = e.target.closest('button[data-k]'); if (!b) return;\n    filterKind = b.dataset.k;\n    [...$('kindSeg').children].forEach(c => c.classList.toggle('on', c === b));\n    renderList();\n});\n$('items').addEventListener('toggle', e => {\n    const d = e.target.closest && e.target.closest('details.item'); if (!d) return;\n    if (d.open) openKeys.add(d.dataset.key); else openKeys.delete(d.dataset.key);\n}, true);\n\n$('items').addEventListener('click', async e => {\n    const b = e.target.closest('button[data-act]'); if (!b) return;\n    const it = allItems().find(x => x.key === b.dataset.key); if (!it) return;\n    const act = b.dataset.act;\n    if (act === 'edit') openEditor({ kind: it.kind, name: it.name, target: it.target || '' });\n    else if (act === 'use') {\n        if (!it.host) { $('target').focus(); $('chipsHint').textContent = 'ساب‌دامنهٔ workers.dev خوانده نشد. آدرس کامل را خودت بنویس.'; return; }\n        $('target').value = it.host; syncChips(); $('cardDeploy').scrollIntoView({ behavior: 'smooth', block: 'start' });\n    } else if (act === 'retarget') {\n        document.querySelector('input[name=mode][value=update]').checked = true; toggleMode();\n        $('project').value = it.name;\n        if (it.target) { $('target').value = it.target; syncChips(); }\n        $('cardDeploy').scrollIntoView({ behavior: 'smooth', block: 'start' });\n        $('target').focus();\n    } else if (act === 'copy') {\n        const old = b.textContent;\n        try { await navigator.clipboard.writeText(it.host || it.name); b.textContent = 'کپی شد'; } catch { b.textContent = 'کپی نشد'; }\n        setTimeout(() => { b.textContent = old; }, 1400);\n    }\n});\n\n/* ---- Worker details (bindings…) in small batches ---- */\nasync function loadDetails() {\n    const run = ++detRun;\n    const names = scanned.workers.map(w => w.name).filter(n => !details[n] || details[n].error);\n    const prog = $('detProg');\n    if (!names.length) { prog.hidden = true; return; }\n    prog.hidden = false;\n    const token = getToken();\n    let done = 0;\n    for (let i = 0; i < names.length; i += 6) {\n        if (run !== detRun) return;\n        const batch = names.slice(i, i + 6);\n        try {\n            const r = await postJson('/api/inspect', { token, names: batch });\n            for (const d of r.items) details[d.name] = d;\n        } catch (e) {\n            for (const n of batch) details[n] = { name: n, error: e.message };\n        }\n        done += batch.length;\n        $('detBar').style.width = Math.round(done / names.length * 100) + '%';\n        $('detText').textContent = 'خواندن مشخصات Workerها: ' + fa(done) + ' از ' + fa(names.length);\n        for (const n of batch) {\n            const el = $('items').querySelector(`details.item[data-key=\"${CSS.escape('workers:' + n)}\"] dl.specs`);\n            const it = allItems().find(x => x.key === 'workers:' + n);\n            if (el && it) el.innerHTML = specsHtml(it);\n        }\n    }\n    if (run === detRun) setTimeout(() => { if (run === detRun) prog.hidden = true; }, 800);\n}\n\n/* =================== code editor =================== */\nconst ed = { kind: 'workers', name: '', isNew: false, readonly: false };\n\nfunction updateInfo() {\n    const v = $('eCode').value;\n    $('eInfo').textContent = v ? `${fa(v.split('\\n').length)} خط · ${fa((new Blob([v]).size / 1024).toFixed(1))} کیلوبایت` : '';\n}\nfunction edNote(text) { const n = $('eNote'); n.hidden = !text; n.textContent = text || ''; }\nasync function fetchTemplate(target) {\n    const r = await postJson('/api/code', { kind: 'template', target });\n    return r.text;\n}\n\nasync function openEditor({ kind, name, isNew, target }) {\n    Object.assign(ed, { kind, name: name || '', isNew: !!isNew, readonly: false });\n    $('eTitle').textContent = isNew ? 'دیپلوی جدید با کد دلخواه' : `ویرایش ${KIND[kind]}: ${name}`;\n    $('eNewRow').hidden = !isNew;\n    $('eKind').value = kind; $('eName').value = '';\n    $('eTarget').value = target || $('target').value.trim();\n    $('eCode').value = ''; $('eCode').readOnly = false;\n    $('eTerm').hidden = true; $('eTerm').textContent = '';\n    $('eSave').disabled = false;\n    edNote('');\n    updateInfo();\n    $('editor').hidden = false; lockBody(true);\n    if (isNew) { edNote('کد را بنویس/بچسبان یا «قالب رله» را بزن. Worker جدید با workers.dev فعال ساخته می‌شود و Pages جدید یک پروژهٔ تازه است.'); $('eCode').focus(); return; }\n    if (kind === 'pages') {\n        edNote('کد فعلی پروژهٔ Pages از طریق API قابل خواندن نیست. ویرایشگر با قالب رله پر شده؛ ذخیره یعنی یک دیپلوی جدید که جایگزین نسخهٔ فعلی می‌شود (برگشت: Deployments ← Rollback).');\n        try { $('eCode').value = await fetchTemplate(target || ''); } catch (e) { edNote(e.message); }\n        updateInfo();\n        return;\n    }\n    $('eCode').value = 'در حال خواندن کد…'; $('eCode').readOnly = true; $('eSave').disabled = true;\n    try {\n        const r = await postJson('/api/code', { token: getToken(), kind: 'workers', name });\n        if (!$('editor').hidden && ed.name === name) {\n            $('eCode').value = r.text;\n            if (r.parts > 1) { ed.readonly = true; edNote('این Worker چند ماژول دارد؛ برای اینکه چیزی خراب نشود فقط خواندنی است.'); }\n            else { $('eCode').readOnly = false; $('eSave').disabled = false; edNote('Bindingها، Secretها و تنظیمات Worker هنگام ذخیره حفظ می‌شوند.'); }\n            updateInfo();\n        }\n    } catch (e) { $('eCode').value = ''; edNote('خواندن کد ممکن نشد: ' + e.message); }\n}\nfunction closeEditor() { $('editor').hidden = true; lockBody(false); }\n$('eClose').addEventListener('click', closeEditor);\n$('eCancel').addEventListener('click', closeEditor);\n$('editor').addEventListener('click', e => { if (e.target === $('editor')) closeEditor(); });\n$('eCode').addEventListener('input', updateInfo);\n$('newBtn').addEventListener('click', () => openEditor({ kind: 'workers', isNew: true }));\n$('eTpl').addEventListener('click', async () => {\n    if ($('eCode').value.trim() && !ed.readonly && !confirm('کد فعلی با قالب رله عوض شود؟')) return;\n    try { $('eCode').value = await fetchTemplate($('eTarget').value.trim()); updateInfo(); } catch (e) { edNote(e.message); }\n});\n$('eFile').addEventListener('click', () => $('eFileIn').click());\n$('eFileIn').addEventListener('change', async () => {\n    const f = $('eFileIn').files[0]; if (!f) return;\n    $('eCode').value = await f.text(); $('eCode').readOnly = false; updateInfo();\n    $('eFileIn').value = '';\n});\n$('eSave').addEventListener('click', async () => {\n    const term = $('eTerm'), log = logTo(term);\n    term.hidden = false; term.textContent = '';\n    const kind = ed.isNew ? $('eKind').value : ed.kind;\n    const name = ed.isNew ? $('eName').value.trim() : ed.name;\n    const code = $('eCode').value;\n    if (ed.readonly) return;\n    if (!name) { log('error', 'نام را بنویس.'); return; }\n    if (!code.trim()) { log('error', 'کد خالی است.'); return; }\n    if (!ed.isNew && !confirm(`کد فعلی «${name}» با این متن جایگزین شود؟`)) { term.hidden = true; return; }\n    setBusy($('eSave'), true, 'در حال دیپلوی…');\n    try {\n        const r = await postJson('/api/save', { token: getToken(), kind, name, isNew: ed.isNew, code });\n        log('success', (r.created ? 'ساخته و دیپلوی شد: ' : 'دیپلوی شد: ') + KIND[kind] + ' «' + r.name + '»');\n        if (r.url) log('info', r.url);\n        if (r.warning) log('warn', r.warning);\n        if (ed.isNew) { ed.isNew = false; ed.kind = kind; ed.name = r.name; $('eNewRow').hidden = true; $('eTitle').textContent = `ویرایش ${KIND[kind]}: ${r.name}`; }\n        doScan(true);\n    } catch (e) { log('error', 'ذخیره نشد: ' + e.message); }\n    setBusy($('eSave'), false, 'ذخیره و دیپلوی');\n});\n\n/* =================== deploy relay =================== */\nconst HOST_RE = /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\\.)+[a-z]{2,}$/;\n$('deployBtn').addEventListener('click', async () => {\n    const term = $('term');\n    term.hidden = false; term.textContent = ''; $('cardResult').hidden = true;\n    const log = logTo(term);\n\n    const target = $('target').value.trim().toLowerCase().replace(/^[a-z]+:\\/\\//, '').replace(/[/?#].*$/, '');\n    if (!HOST_RE.test(target)) { log('error', 'آدرس Worker معتبر نیست. نمونه: name.account.workers.dev'); return; }\n    const mode = document.querySelector('input[name=mode]:checked').value;\n    const body = { token: getToken(), target, mode, project: mode === 'update' ? $('project').value : '' };\n\n    setBusy($('deployBtn'), true, 'در حال دیپلوی…');\n    let result = null, failed = false;\n    try {\n        const res = await fetch(API + '/api/deploy' + QS, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });\n        if (!res.body) throw new Error('پاسخی از سرور نیامد.');\n        const reader = res.body.getReader(), dec = new TextDecoder();\n        let buf = '';\n        const handle = line => {\n            if (!line.trim()) return;\n            let ev; try { ev = JSON.parse(line); } catch { return; }\n            if (ev.type === 'complete') { try { result = JSON.parse(ev.message); } catch { } return; }\n            if (ev.type === 'error') failed = true;\n            log(ev.type, ev.message);\n        };\n        for (;;) {\n            const { done, value } = await reader.read();\n            if (done) break;\n            buf += dec.decode(value, { stream: true });\n            const lines = buf.split('\\n'); buf = lines.pop();\n            lines.forEach(handle);\n        }\n        handle(buf);\n    } catch (e) { failed = true; log('error', e.message); }\n    setBusy($('deployBtn'), false, 'دیپلوی رله');\n\n    if (result && !failed) {\n        $('resUrl').textContent = result.url;\n        $('resOpen').href = result.url + '/';\n        $('cardResult').hidden = false;\n        $('cardResult').scrollIntoView({ behavior: 'smooth', block: 'center' });\n        doScan(true);\n    }\n});\n\n/* =================== copy buttons =================== */\ndocument.addEventListener('click', async e => {\n    const b = e.target.closest('[data-copy-from],[data-copy]');\n    if (!b) return;\n    const text = b.dataset.copy ?? $(b.dataset.copyFrom).textContent;\n    const old = b.textContent;\n    try { await navigator.clipboard.writeText(text); b.textContent = 'کپی شد'; }\n    catch { b.textContent = 'کپی نشد'; }\n    setTimeout(() => { b.textContent = old; }, 1400);\n});\n\n/* =================== help panel =================== */\nconst H = {\n    p: t => `<p>${t}</p>`,\n    lead: t => `<p class=\"lead\">${t}</p>`,\n    ol: items => `<ol>${items.map(i => `<li>${i}</li>`).join('')}</ol>`,\n    ul: items => `<ul>${items.map(i => `<li>${i}</li>`).join('')}</ul>`,\n    kv: rows => `<div class=\"kv\">${rows.map(([k, v, s]) => `<div><span>${k}</span><b class=\"${s || ''}${/[آ-ی]/.test(v) ? ' fa' : ''}\">${v}</b></div>`).join('')}</div>`,\n    code: c => `<div class=\"code\"><button type=\"button\" class=\"mini\" data-copy=\"${c.replace(/\"/g, '&quot;')}\">کپی</button>${c.replace(/</g, '&lt;')}</div>`,\n    note: (t, kind = 'tip') => `<div class=\"note ${kind}\">${t}</div>`,\n    l: t => `<span class=\"ltr\">${t}</span>`\n};\nconst TAGS = {\n    map: ['t-wz', 'نقشهٔ راه'], cf: ['t-cf', 'کلادفلر'], ar: ['t-ar', 'آروان'], wz: ['t-wz', 'همین ویزارد'],\n    ts: ['t-ts', 'تست'], bad: ['t-bad', 'عیب‌یابی']\n};\n\nconst STEPS = [\n    {\n        tag: 'map', title: 'نقشهٔ راه: چرا Pages؟',\n        html: [\n            H.lead('هدف: دامنه‌ات روی آروان باشد، سرویس ابری روشن باشد، و ترافیک به Worker اصلی‌ات در کلادفلر برسد.'),\n            `<div class=\"flow\"><span>کاربر</span><em>◂</em><span class=\"arv\">CDN آروان</span><em>◂</em><span class=\"cfp\">Pages (رله)</span><em>◂</em><span class=\"cfp\">Worker اصلی</span></div>`,\n            H.p('Worker روی workers.dev با دامنهٔ بیرونی نمی‌نشیند و Route و Custom Domain خود Worker فقط وقتی کار می‌کنند که DNS دامنه روی کلادفلر باشد. تنظیم «هدر هاست» دلخواه در آروان هم فقط در بسته‌های بالاتر هست.'),\n            H.p('راه رایگان: یک پروژهٔ Pages که کدش فقط یک رله است. Pages دامنهٔ بیرونی را با CNAME قبول می‌کند و هر درخواست (حتی WebSocket) را به Worker اصلی می‌فرستد.'),\n            H.p('پیش‌نیازها:'),\n            H.ul(['حساب کلادفلر', 'Worker اصلی که روی ' + H.l('workers.dev') + ' جواب می‌دهد', 'دامنه‌ای که DNS آن روی آروان است (برای زیردامنه، مثل ' + H.l('vv.example.ir') + ')']),\n            H.note('این روش رسمی و تضمین‌شده نیست و آزمایشی است. همیشه با یک زیردامنهٔ جدا شروع کن و راه برگشت (گام ۱۲) را بلد باش.', 'warn')\n        ]\n    },\n    {\n        tag: 'cf', title: 'ساخت توکن API',\n        html: [\n            H.lead('ویزارد با این توکن اکانتت را اسکن می‌کند و رله را می‌سازد.'),\n            H.ol([\n                'در همین صفحه روی لینک <b>ساخت توکن با مجوزهای لازم</b> بزن. صفحهٔ کلادفلر با مجوزهای آماده باز می‌شود.',\n                'دکمهٔ <b>Continue to summary</b> و بعد <b>Create Token</b> را بزن.',\n                'توکن فقط یک بار نشان داده می‌شود. آن را کپی کن.'\n            ]),\n            H.p('مجوزهای لازم:'),\n            H.kv([['Cloudflare Pages', 'Edit'], ['Workers Scripts', 'Edit'], ['Account Settings', 'Read']]),\n            H.note('توکن را برای کسی نفرست. بعد از کار می‌توانی آن را در کلادفلر حذف کنی.')\n        ]\n    },\n    {\n        tag: 'wz', title: 'اسکن اکانت و دیپلوی رله',\n        html: [\n            H.ol([\n                'توکن را در کادر <b>۱</b> بچسبان و <b>اسکن اکانت</b> را بزن. لیست همهٔ Workerها و Pagesها با مشخصاتشان در کادر <b>۲</b> می‌آید.',\n                'در کادر <b>۳</b> آدرس Worker اصلی را بنویس یا از چیپ‌های Worker و Pagesِ اکانت انتخاب کن. نمونه: ' + H.l('name.account.workers.dev'),\n                '<b>پروژهٔ جدید</b> را بگذار. اگر قبلاً رله ساخته‌ای و فقط می‌خواهی مقصد را عوض کنی، <b>به‌روزرسانی پروژهٔ موجود</b> را بزن.',\n                'روی <b>دیپلوی رله</b> بزن و صبر کن تا پیام موفقیت بیاید.'\n            ]),\n            H.p('خروجی یک آدرس ' + H.l('pages.dev') + ' است. همین را برای گام‌های بعد لازم داری.'),\n            H.note('ویزارد در فایل رله فقط یک خط را عوض می‌کند: ' + H.l('const DEFAULT_TARGET = \"آدرس تو\"') + '. بقیهٔ کد همان رلهٔ اصلی است.'),\n            H.p('<b>ویرایش و مدیریت:</b> هر مورد در لیست کادر ۲ را باز کن تا مشخصاتش را ببینی. <b>ویرایش کد</b> کد Worker را می‌خواند و بعد از ذخیره، Bindingها و Secretها را نگه می‌دارد. برای Pages کد فعلی قابل خواندن نیست و ذخیره یک دیپلوی تازه می‌سازد. <b>تغییر مقصد رله</b> مقصد یک رلهٔ موجود را عوض می‌کند و <b>دیپلوی جدید با کد دلخواه</b> هر Worker یا Pages تازه‌ای را با کد خودت می‌سازد.')\n        ]\n    },\n    {\n        tag: 'ts', title: 'تست آدرس pages.dev',\n        html: [\n            H.lead('قبل از دست زدن به دامنه، مطمئن شو رله خودش درست کار می‌کند.'),\n            H.ol(['آدرس ' + H.l('pages.dev') + ' را در مرورگر باز کن.', 'مسیری را که در Worker اصلی داری امتحان کن، مثلاً ' + H.l('/panel') + '. باید همان صفحه‌ای را ببینی که روی خود Worker می‌آید.']),\n            H.note('اگر خطا دیدی به گام ۱۲ برو. معمولاً آدرس مقصد اشتباه است.', 'warn')\n        ]\n    },\n    {\n        tag: 'cf', title: 'ثبت دامنه در Pages',\n        html: [\n            H.ol([\n                'Workers &amp; Pages ← پروژهٔ رله ← تب <b>Custom domains</b>.',\n                '<b>Set up a domain</b> را بزن و نام کامل زیردامنه را بنویس: ' + H.l('vv.example.ir'),\n                'روی <b>Continue</b> بزن. دو گزینه می‌بینی: <b>Cloudflare DNS</b> و <b>My DNS provider</b>. گزینهٔ <b>My DNS provider</b> را انتخاب کن.',\n                'دکمهٔ <b>Activate domain</b> را بزن.'\n            ]),\n            H.note('گزینهٔ Begin DNS transfer یعنی انتقال کل دامنه به کلادفلر. ما DNS را روی آروان نگه می‌داریم، پس آن را نزن.', 'warn'),\n            H.p('کلادفلر حالا منتظر می‌ماند تا CNAME را ببیند. وضعیت اول <b>Pending</b> است.')\n        ]\n    },\n    {\n        tag: 'ar', title: 'CNAME موقت با سرویس ابری خاموش',\n        html: [\n            H.lead('کلادفلر برای تأیید دامنه باید CNAME را مستقیم ببیند. پس این رکورد موقتاً با سرویس ابری خاموش ساخته می‌شود.'),\n            H.p('پنل آروان ← دامنه ← رکوردهای DNS ← <b>رکورد جدید</b>:'),\n            H.kv([['نوع رکورد', 'CNAME'], ['عنوان', 'vv'], ['مقدار', 'name.pages.dev'], ['مدت زمان اعتبار', '۲ دقیقه'], ['استفاده از سرویس ابری', 'خاموش', 'off']]),\n            H.p('به‌جای ' + H.l('name.pages.dev') + ' آدرس پروژهٔ خودت را بنویس. ' + H.l('vv') + ' هم نام زیردامنه‌ات است.'),\n            H.note('این رکورد را بعد از ساخت حذف نکن. تا Active شدن دامنه لازم است.', 'warn')\n        ]\n    },\n    {\n        tag: 'cf', title: 'منتظر Active بمان',\n        html: [\n            H.ol(['به تب <b>Custom domains</b> پروژه برگرد.', 'وضعیت دامنه از <b>Pending</b> به <b>Active</b> می‌رود. چند دقیقه صبر کن و صفحه را تازه کن.', 'وقتی Active شد، دامنه را در مرورگر باز کن. باید همان صفحهٔ رله را با گواهی معتبر ببینی.']),\n            H.note('بعد از حدود ده دقیقه هنوز Pending بود؟ نام رکورد، مقدار CNAME و خاموش بودن سرویس ابری را دوباره چک کن.', 'warn')\n        ]\n    },\n    {\n        tag: 'ts', title: 'تست آی‌پی کلادفلر',\n        html: [\n            H.lead('برای رکورد A باید یک آی‌پی کلادفلر انتخاب کنی که از مسیر آروان جواب بدهد. اول از رایانه‌ات امتحان کن (چیزی را تغییر نمی‌دهد).'),\n            H.code('curl -I --resolve vv.example.ir:443:104.18.32.49 https://vv.example.ir/'),\n            H.p('نام دامنه را با دامنهٔ خودت عوض کن. خروجی سالم یعنی کد ۲۰۰ یا ریدایرکت، نه خطای گواهی و نه قطع ارتباط.'),\n            H.p('آی‌پی‌های نمونه برای امتحان:'),\n            H.kv([['۱', '104.18.32.49'], ['۲', '104.16.132.229'], ['۳', '162.159.135.42'], ['۴', '188.114.96.3'], ['۵', '172.66.47.107']]),\n            H.note('جواب دادن از رایانهٔ تو ثابت نمی‌کند آروان هم به آن می‌رسد. امتحان واقعی در گام بعد است. اگر آنجا ۵۰۴ گرفتی، فقط آی‌پی را عوض کن.')\n        ]\n    },\n    {\n        tag: 'ar', title: 'رکورد A با سرویس ابری روشن',\n        html: [\n            H.ol(['رکورد CNAME موقت را <b>حذف کن</b>. A و CNAME نباید همزمان روی یک نام باشند.', 'رکورد جدید بساز:']),\n            H.kv([['نوع رکورد', 'A'], ['عنوان', 'vv'], ['مقدار', '172.66.47.107'], ['مدت زمان اعتبار', '۲ دقیقه'], ['استفاده از سرویس ابری', 'روشن', 'on']]),\n            H.p('همین‌جا (یا در تنظیمات CDN دامنه) این‌ها را بگذار:'),\n            H.kv([['پروتکل ارتباطی با سرور اصلی', 'HTTPS'], ['پورت', '443'], ['هدر هاست', 'پیش‌فرض (همان دامنه)'], ['WebSocket', 'روشن', 'on']]),\n            H.note('هدر هاست را عوض نکن. Pages خودش دامنهٔ تو را می‌شناسد و به همین خاطر به بستهٔ گران‌تر نیازی نیست.'),\n            H.note('بعد از ذخیره، وضعیت دامنه را در Pages ببین. تغییر رکورد ممکن است آن را از Active بیندازد. اگر افتاد، گام ۱۲ را بخوان.', 'warn')\n        ]\n    },\n    {\n        tag: 'ar', title: 'گواهی HTTPS و هدایت',\n        html: [\n            H.ol(['در بخش <b>تنظیمات HTTPS</b> دامنه، گواهی زیردامنه را فعال کن تا مرورگر خطای گواهی ندهد.', 'بعد از اینکه سایت درست باز شد، <b>هدایت خودکار به HTTPS</b> را روشن کن.']),\n            H.p('آروان باید با گواهی معتبر به Pages وصل شود. بررسی گواهی را خاموش نکن.')\n        ]\n    },\n    {\n        tag: 'ts', title: 'تست نهایی',\n        html: [\n            H.ol([\n                'در پنجرهٔ خصوصی، ' + H.l('https://vv.example.ir/panel') + ' را باز کن (با موبایل و وای‌فای هر دو).',\n                'در کلاینت پروکسی کانفیگ را با این مقادیر تست کن:'\n            ]),\n            H.kv([['آدرس', 'vv.example.ir'], ['پورت', '443'], ['TLS', 'روشن', 'on'], ['SNI و Host', 'vv.example.ir'], ['شبکه', 'ws']]),\n            H.p('مسیر (path) و بقیهٔ تنظیمات همان است که Worker اصلی انتظار دارد.'),\n            H.note('اگر صفحه باز می‌شود ولی کلاینت وصل نمی‌شود، اول WebSocket را در تنظیمات CDN آروان چک کن.')\n        ]\n    },\n    {\n        tag: 'bad', title: 'عیب‌یابی و راه برگشت',\n        html: [\n            `<dl class=\"err\">\n<dt><span class=\"tag t-bad\">۵۰۴</span> از آروان</dt><dd>آروان به مبدأ نرسیده. آی‌پی رکورد A را عوض کن و چند دقیقه صبر کن.</dd>\n<dt><span class=\"tag t-bad\">۵۲۲ / ۵۲۵ / ۵۲۶</span></dt><dd>پروتکل مبدأ را روی HTTPS و پورت ۴۴۳ بگذار و گواهی دامنه را چک کن.</dd>\n<dt><span class=\"tag t-bad\">۵۰۲</span> از رله</dt><dd>آدرس مقصد اشتباه است یا Worker اصلی پایین است. آدرس workers.dev را مستقیم باز کن و ویزارد را با آدرس درست دوباره اجرا کن (به‌روزرسانی پروژهٔ موجود).</dd>\n<dt><span class=\"tag t-bad\">۱۰۴۲</span></dt><dd>کلادفلر اجازه نمی‌دهد این Worker با fetch معمولی به Worker دیگر درخواست بزند. باید در Settings ← Bindings پروژه یک Service binding بسازی و کد رله را عوض کنی.</dd>\n<dt>پنل باز می‌شود ولی پروکسی وصل نمی‌شود</dt><dd>WebSocket در آروان خاموش است یا path و Host کانفیگ درست نیست.</dd>\n<dt>دامنه در Pages از Active افتاد</dt><dd>به راه برگشت برو.</dd>\n</dl>`,\n            H.p('<b>راه برگشت:</b> رکورد A را حذف کن، دوباره CNAME با همان مقدار گام ۶ و سرویس ابری خاموش بساز، و در Pages منتظر Active بمان.'),\n            H.note('اگر نسخهٔ جدید رله خراب بود: در Pages ← Deployments روی نسخهٔ سالم سه‌نقطه ← Rollback to this deployment را بزن.')\n        ]\n    },\n    {\n        tag: 'map', title: 'هزینه و محدودیت‌ها',\n        html: [\n            H.ul([\n                'Pages Functions در پلن رایگان روزی ۱۰۰ هزار درخواست دارد. این سهمیه با Workers مشترک است و نیمه‌شب به وقت جهانی دوباره پر می‌شود.',\n                'هر درخواست از رله می‌گذرد و بعد به Worker اصلی می‌رسد، پس احتمالاً دو بار از سهمیه کم می‌شود. بعد از چند روز مصرف را در داشبورد ببین.',\n                'پروکسی ترافیک زیادی می‌سازد. با زیاد شدن کاربر، سهمیه زودتر تمام می‌شود.',\n                'بستهٔ پایهٔ آروان با روش بالا نیازی به ارتقا ندارد.'\n            ]),\n            H.p('تغییر مقصد بعداً: ویزارد را دوباره باز کن، <b>به‌روزرسانی پروژهٔ موجود</b> را انتخاب کن و آدرس تازه را بده.'),\n            H.note('تمام شد. حالا می‌توانی راهنما را ببندی.')\n        ]\n    }\n];\n\nconst help = $('help'), hBody = $('hBody'), hBar = $('hBar');\nlet cur = 0, lastFocus = null;\nSTEPS.forEach((s, i) => {\n    const b = document.createElement('button');\n    b.type = 'button'; b.setAttribute('role', 'tab'); b.setAttribute('aria-label', 'گام ' + fa(i + 1) + ': ' + s.title);\n    b.addEventListener('click', () => show(i));\n    hBar.appendChild(b);\n});\nfunction show(i) {\n    cur = Math.max(0, Math.min(STEPS.length - 1, i));\n    const s = STEPS[cur], [cls, label] = TAGS[s.tag];\n    hBody.innerHTML = `<span class=\"tag ${cls}\"><i></i>${label}</span><h3 id=\"hTitle\">${s.title}</h3>${s.html.join('')}`;\n    hBody.scrollTop = 0;\n    $('hCount').textContent = 'گام ' + fa(cur + 1) + ' از ' + fa(STEPS.length);\n    [...hBar.children].forEach((b, k) => {\n        b.className = k < cur ? 'done' : k === cur ? 'cur' : '';\n        b.setAttribute('aria-selected', k === cur);\n    });\n    $('hPrev').disabled = cur === 0;\n    const last = cur === STEPS.length - 1;\n    $('hNext').textContent = last ? 'بستن ✓' : 'بعدی ←';\n}\nfunction openHelp(i = cur) {\n    lastFocus = document.activeElement;\n    help.hidden = false; document.body.style.overflow = 'hidden';\n    show(i); $('hClose').focus();\n}\nfunction closeHelp() {\n    help.hidden = true; document.body.style.overflow = '';\n    if (lastFocus && lastFocus.focus) lastFocus.focus();\n}\n$('helpBtn').addEventListener('click', () => openHelp());\n$('resHelp').addEventListener('click', () => openHelp(4));\n$('hClose').addEventListener('click', closeHelp);\n$('hPrev').addEventListener('click', () => show(cur - 1));\n$('hNext').addEventListener('click', () => { if (cur === STEPS.length - 1) closeHelp(); else show(cur + 1); });\nhelp.addEventListener('click', e => { if (e.target === help) closeHelp(); });\ndocument.addEventListener('keydown', e => {\n    if (!$('editor').hidden && e.key === 'Escape' && help.hidden) { closeEditor(); return; }\n    if (help.hidden) return;\n    if (e.key === 'Escape') closeHelp();\n    else if (e.key === 'ArrowLeft') { if (cur < STEPS.length - 1) show(cur + 1); }\n    else if (e.key === 'ArrowRight') show(cur - 1);\n    else if (e.key === 'Tab') {\n        const f = [...help.querySelectorAll('button:not([disabled])')].filter(x => x.tabIndex !== -1);\n        const first = f[0], last = f[f.length - 1];\n        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }\n        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }\n    }\n});\n</script>\n</body>\n</html>\n";

const RL_PROJECT_RE = /^[a-z0-9][a-z0-9-]{0,57}$/;
const RL_WORKER_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;
const RL_HOST_RE = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;
const RL_MAX_BYTES = 10 * 1024 * 1024;

const rlToday = () => new Date().toISOString().split('T')[0];
const rlJson = (obj, status = 200) => new Response(JSON.stringify(obj), {
    status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
});
function rlRand(len) {
    const cs = 'abcdefghijklmnopqrstuvwxyz0123456789';
    const buf = crypto.getRandomValues(new Uint8Array(len));
    return Array.from(buf, b => cs[b % cs.length]).join('');
}
// "https://A.B.workers.dev/panel" -> "a.b.workers.dev"; throws on anything that is not a plain host name
function rlCleanTarget(raw) {
    const t = String(raw ?? '').trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/[/?#].*$/, '').replace(/:\d+$/, '');
    if (!t) throw new Error('آدرس Worker خالی است.');
    if (!RL_HOST_RE.test(t)) throw new Error('آدرس Worker معتبر نیست. نمونهٔ درست: name.account.workers.dev');
    return t;
}
const rlTemplate = (target) => RL_CODE.replace('__TARGET__', () => target || 'name.account.workers.dev');
const rlIsModule = (code) => /(^|[\n;}])\s*(export\s+(default|\{|const|let|var|function|async|class)|import\s*[\w{*'"])/.test(code);
function rlValidate(code) {
    if (!code || !code.trim()) throw new Error('کد خالی است.');
    if (code.length > RL_MAX_BYTES) throw new Error('کد بزرگ‌تر از ۱۰ مگابایت است.');
    if (/^\s*<(!doctype|html)/i.test(code)) throw new Error('این یک صفحهٔ HTML است، نه کد جاوااسکریپت.');
}
function rlWorkerName(raw) {
    const n = String(raw ?? '').trim();
    if (!RL_WORKER_RE.test(n)) throw new Error('نام Worker معتبر نیست.');
    return n;
}
function rlPagesName(raw) {
    const n = String(raw ?? '').trim();
    if (!RL_PROJECT_RE.test(n)) throw new Error('نام پروژهٔ Pages معتبر نیست (حروف کوچک انگلیسی، عدد و -).');
    return n;
}
function rlCleanPlacement(p) {
    if (!p || typeof p !== 'object') return null;
    if (p.region) return { region: p.region };
    if (p.hostname) return { hostname: p.hostname };
    if (p.host) return { host: p.host };
    if (p.mode && p.mode !== 'off') return { mode: p.mode };
    return null;
}
const rlPlacementStr = (p) => { p = rlCleanPlacement(p); return !p ? '' : p.region || p.mode || (p.hostname ? 'hostname:' + p.hostname : 'host:' + p.host); };
// secrets are never returned by Cloudflare: they are kept through `keep_bindings`
function rlBindingsForUpload(bindings) {
    return bindings.filter(b => b.type !== 'secret_text' && b.type !== 'secret_key').map(b =>
        b.type === 'd1' ? { type: 'd1', name: b.name, id: b.id ?? b.database_id } : b);
}

function rlStream() {
    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter(), e = new TextEncoder();
    const send = (type, message) => writer.write(e.encode(JSON.stringify({ type, message }) + '\n'));
    return {
        readable,
        info: m => send('info', m), success: m => send('success', m), warn: m => send('warn', m),
        error: m => send('error', m), complete: m => send('complete', m),
        close: () => writer.close()
    };
}

/* --------------------------- Cloudflare account --------------------------- */
class RelayAccount {
    constructor(token, id, email) { this.token = token; this.id = id; this.email = email; }

    static async request(token, method, path, body) {
        const isForm = body instanceof FormData;
        const res = await fetch(CF_API + path, {
            method,
            headers: { Authorization: `Bearer ${token}`, ...(isForm || body === undefined ? {} : { 'Content-Type': 'application/json' }) },
            body: body === undefined ? undefined : isForm ? body : JSON.stringify(body)
        });
        let data = {};
        try { data = await res.json(); } catch { }
        if (!res.ok || data.success === false) {
            const errs = Array.isArray(data.errors) ? data.errors : [];
            const err = new Error(errs.length ? errs.map(e => `${e.message ?? JSON.stringify(e)}${e.code ? ` (code ${e.code})` : ''}`).join('; ') : `HTTP ${res.status}`);
            err.status = res.status;
            throw err;
        }
        return data.result;
    }

    static async create(token) {
        if (!token) throw new Error('توکن API خالی است.');
        let v;
        try { v = await RelayAccount.request(token, 'GET', '/user/tokens/verify'); }
        catch (e) { throw new Error(`توکن پذیرفته نشد: ${e.message}`); }
        if (v.status !== 'active') throw new Error(`توکن فعال نیست (${v.status}).`);

        const accounts = await RelayAccount.request(token, 'GET', '/accounts');
        if (!accounts?.length) throw new Error('هیچ اکانتی برای این توکن پیدا نشد. مجوز «Account Settings: Read» را در توکن بگذار.');

        let email = '';
        try { const u = await RelayAccount.request(token, 'GET', '/user'); email = u.email ?? ''; } catch { }
        return new RelayAccount(token, accounts[0].id, email || accounts[0].name || '');
    }

    api(method, path, body) { return RelayAccount.request(this.token, method, `/accounts/${this.id}${path}`, body); }

    async devSubdomain() {
        try { const r = await this.api('GET', '/workers/subdomain'); return r?.subdomain ? `${r.subdomain}.workers.dev` : ''; }
        catch { return ''; }
    }

    /* ---- workers ---- */
    async listWorkers() {
        const list = await this.api('GET', '/workers/scripts');
        return (list ?? []).map(s => ({
            name: s.id, modified: s.modified_on ?? '', created: s.created_on ?? '',
            handlers: Array.isArray(s.handlers) ? s.handlers : [],
            compat: s.compatibility_date ?? '', placement: s.placement_mode ?? '',
            modules: s.has_modules ?? null
        })).sort((a, b) => String(b.modified).localeCompare(String(a.modified)));
    }

    async workerExists(name) {
        const res = await fetch(`${CF_API}/accounts/${this.id}/workers/scripts/${name}/settings`, { headers: { Authorization: `Bearer ${this.token}` } });
        return res.status === 200;
    }

    // bindings + the settings that must be carried over when the script is uploaded again
    async scriptSettings(name) {
        let s = null;
        try { s = await this.api('GET', `/workers/scripts/${name}/settings`); } catch { }
        let bindings = Array.isArray(s?.bindings) ? s.bindings : null;
        if (!bindings) {
            try { const b = await this.api('GET', `/workers/scripts/${name}/bindings`); if (Array.isArray(b)) bindings = b; } catch { }
        }
        return {
            bindings,
            compatibility_date: s?.compatibility_date,
            compatibility_flags: s?.compatibility_flags,
            placement: rlCleanPlacement(s?.placement),
            observability: s?.observability,
            limits: s?.limits,
            logpush: s?.logpush
        };
    }

    // never throws: a Worker that cannot be read is reported with its error
    async inspectWorker(name) {
        try {
            const [s, sub] = await Promise.all([
                this.scriptSettings(name),
                this.api('GET', `/workers/scripts/${name}/subdomain`).catch(() => null)
            ]);
            return {
                name,
                bindings: (s.bindings ?? []).map(b => ({ type: b.type, name: b.name })),
                bindingsKnown: !!s.bindings,
                compat: s.compatibility_date ?? '', flags: s.compatibility_flags ?? [],
                placement: rlPlacementStr(s.placement),
                observability: typeof s.observability?.enabled === 'boolean' ? s.observability.enabled : null,
                subdomain: typeof sub?.enabled === 'boolean' ? sub.enabled : null
            };
        } catch (err) { return { name, error: err.message ?? String(err) }; }
    }

    // the deployed module(s): multipart for ES modules, plain text for service workers
    async scriptText(name) {
        const res = await fetch(`${CF_API}/accounts/${this.id}/workers/scripts/${name}`, { headers: { Authorization: `Bearer ${this.token}` } });
        if (!res.ok) { const e = new Error(`خواندن Worker «${name}» ممکن نشد (HTTP ${res.status}).`); e.status = res.status; throw e; }
        if (/multipart\/form-data/i.test(res.headers.get('content-type') || '')) {
            try {
                const fd = await res.clone().formData();
                let best = '', parts = 0;
                for (const [, v] of fd) { const t = typeof v === 'string' ? v : await v.text(); parts++; if (t.length > best.length) best = t; }
                if (best) return { text: best, parts };
            } catch { }
        }
        return { text: await res.text(), parts: 1 };
    }

    async putWorker(name, code, metadata) {
        const form = new FormData();
        const isModule = rlIsModule(code);
        const md = { ...metadata };
        if (!isModule) { delete md.main_module; md.body_part = 'worker.js'; }     // classic service-worker script
        else md.main_module = 'worker.js';
        form.append('metadata', new Blob([JSON.stringify(md)], { type: 'application/json' }));
        form.append('worker.js', new Blob([code], { type: isModule ? 'application/javascript+module' : 'application/javascript' }), 'worker.js');
        return this.api('PUT', `/workers/scripts/${name}`, form);
    }

    // if Cloudflare refuses only because of the placement value, upload again without it and report a warning
    async putWorkerSafe(name, code, metadata) {
        try { await this.putWorker(name, code, metadata); return ''; }
        catch (err) {
            if (!metadata.placement || !/placement|region/i.test(err?.message ?? '')) throw err;
            const { placement, ...rest } = metadata;
            await this.putWorker(name, code, rest);
            return `کلادفلر مقدار Placement (${rlPlacementStr(placement)}) را نپذیرفت؛ Worker با Placement پیش‌فرض آپلود شد.`;
        }
    }

    async enableSubdomain(name) {
        try { await this.api('POST', `/workers/scripts/${name}/subdomain`, { enabled: true, previews_enabled: true }); return ''; }
        catch (err) { return err.message ?? String(err); }
    }

    /* ---- pages ---- */
    async listPages() {
        const list = await this.api('GET', '/pages/projects?per_page=100');
        return (list ?? []).map(p => {
            const prod = p.deployment_configs?.production ?? {};
            const env = prod.env_vars ?? {};
            const t = env.TARGET && typeof env.TARGET.value === 'string' ? env.TARGET.value : '';
            const bindings = [];
            const add = (type, obj) => { for (const k of Object.keys(obj ?? {})) bindings.push({ type, name: k }); };
            add('d1', prod.d1_databases); add('kv', prod.kv_namespaces); add('r2', prod.r2_buckets);
            add('durable_object', prod.durable_object_namespaces); add('service', prod.service_bindings);
            add('queue', prod.queue_producers); add('analytics', prod.analytics_engine_datasets);
            add('hyperdrive', prod.hyperdrive_bindings); add('vectorize', prod.vectorize_bindings);
            if (prod.ai_bindings && Object.keys(prod.ai_bindings).length) bindings.push({ type: 'ai', name: Object.keys(prod.ai_bindings)[0] });
            return {
                name: p.name, subdomain: p.subdomain || `${p.name}.pages.dev`, domains: p.domains ?? [],
                created: p.created_on ?? '', modified: p.latest_deployment?.created_on ?? '',
                branch: p.production_branch ?? '', compat: prod.compatibility_date ?? '', flags: prod.compatibility_flags ?? [],
                envKeys: Object.keys(env), target: t, bindings, placement: rlPlacementStr(prod.placement),
                latestUrl: p.latest_deployment?.url ?? '', relay: !!t || /^relay-/.test(p.name)
            };
        });
    }

    async getPages(name) { return this.api('GET', `/pages/projects/${name}`); }
    async pagesExists(name) { try { await this.getPages(name); return true; } catch { return false; } }

    async createPages(name) {
        const p = await this.api('POST', '/pages/projects', {
            name, production_branch: 'main',
            deployment_configs: { production: { compatibility_date: rlToday() } }
        });
        return p?.subdomain ?? `${name}.pages.dev`;
    }

    // best-effort: lets the scan show where a relay points (the code still has the same address as fallback)
    async setRelayTarget(name, target) {
        try {
            await this.api('PATCH', `/pages/projects/${name}`, { deployment_configs: { production: { env_vars: { TARGET: { type: 'plain_text', value: target } } } } });
            return '';
        } catch (err) { return err.message ?? String(err); }
    }

    deployPages(name, code) {
        const form = new FormData();
        form.append('manifest', '{}');
        form.append('branch', 'main');
        form.append('_worker.js', new Blob([code], { type: 'application/javascript+module' }), '_worker.js');
        return this.api('POST', `/pages/projects/${name}/deployments`, form);
    }
}

async function rlToken(url, env, body) {
    const key = url.searchParams.get('key');
    if (key) {
        if (!env.SECRET || typeof decrypt !== 'function') throw new Error('لینک خصوصی روی این ویزارد فعال نیست (Secret به نام SECRET لازم است).');
        return decrypt(key, env.SECRET);
    }
    const t = String(body?.token ?? '').trim();
    if (!t) throw new Error('توکن API خالی است.');
    return t;
}

/* --------------------------------- router --------------------------------- */
// returns a Response, or null when the request is not for the relay
async function handleRelay(request, env, base) {
    const url = new URL(request.url);
    const p = url.pathname;
    const isApi = request.method === 'POST' && p.startsWith(base + '/api/');
    if (isApi && request.headers.get('Origin') !== url.origin) return new Response('Unauthorized context', { status: 403 });
    const route = isApi ? p.slice(base.length) : '';
    const run = async (fn) => {
        try {
            const body = await request.json().catch(() => ({}));
            return rlJson({ success: true, ...(await fn(body)) });
        } catch (err) { return rlJson({ success: false, error: err.message ?? String(err) }, 400); }
    };
    const account = async (body) => RelayAccount.create(await rlToken(url, env, body));

    // the account: every Worker and Pages project
    if (route === '/api/scan') return run(async (body) => {
        const acc = await account(body);
        const devSub = await acc.devSubdomain();
        let workers = [], workersError = '', pages = [], pagesError = '';
        try { workers = await acc.listWorkers(); } catch (e) { workersError = e.message; }
        try { pages = await acc.listPages(); } catch (e) { pagesError = e.message; }
        return {
            account: { id: acc.id, email: acc.email }, devSub,
            workers: workers.map(w => ({ ...w, host: devSub ? `${w.name}.${devSub}` : '' })),
            pages, workersError, pagesError
        };
    });

    // details (bindings, compatibility, workers.dev status) of a few Workers per request
    if (route === '/api/inspect') return run(async (body) => {
        const acc = await account(body);
        const names = [...new Set((Array.isArray(body.names) ? body.names : []).map(rlWorkerName))].slice(0, 6);
        return { items: await Promise.all(names.map(n => acc.inspectWorker(n))) };
    });

    // the code of a Worker (or the relay template)
    if (route === '/api/code') return run(async (body) => {
        if (body.kind === 'template') return { text: rlTemplate(body.target ? rlCleanTarget(body.target) : '') };
        const acc = await account(body);
        const s = await acc.scriptText(rlWorkerName(body.name));
        return { text: s.text, parts: s.parts, module: rlIsModule(s.text) };
    });

    // save code: edit a Worker / Pages project, or create a new one
    if (route === '/api/save') return run(async (body) => {
        const code = String(body.code ?? '');
        rlValidate(code);
        const acc = await account(body);
        if (body.kind === 'pages') {
            const name = rlPagesName(body.name);
            const exists = await acc.pagesExists(name);
            let subdomain;
            if (body.isNew) {
                if (exists) throw new Error(`پروژهٔ Pages با نام «${name}» از قبل وجود دارد.`);
                subdomain = await acc.createPages(name);
            } else {
                if (!exists) throw new Error(`پروژهٔ Pages «${name}» پیدا نشد.`);
                subdomain = (await acc.getPages(name))?.subdomain ?? `${name}.pages.dev`;
            }
            await acc.deployPages(name, code);
            return {
                name, kind: 'pages', created: !!body.isNew, url: `https://${subdomain}/`,
                warning: rlIsModule(code) ? '' : 'کد از نوع ES module نیست (export default). Pages فقط _worker.js ماژولی را اجرا می‌کند.'
            };
        }
        const name = rlWorkerName(body.name);
        if (body.isNew) {
            if (await acc.workerExists(name)) throw new Error(`Worker با نام «${name}» از قبل وجود دارد.`);
            await acc.putWorker(name, code, { compatibility_date: rlToday(), compatibility_flags: ['nodejs_compat'] });
            const subErr = await acc.enableSubdomain(name);
            const devSub = await acc.devSubdomain();
            return {
                name, kind: 'workers', created: true, url: devSub ? `https://${name}.${devSub}/` : '',
                warning: subErr ? `فعال‌سازی workers.dev تأیید نشد (${subErr}).` : ''
            };
        }
        const settings = await acc.scriptSettings(name);
        if (!settings.bindings) throw new Error('Bindingهای Worker خوانده نشد؛ برای اینکه چیزی از دست نرود متوقف شد.');
        const metadata = {
            main_module: 'worker.js',
            compatibility_date: settings.compatibility_date || rlToday(),
            compatibility_flags: settings.compatibility_flags ?? [],
            bindings: rlBindingsForUpload(settings.bindings),
            keep_bindings: ['secret_text', 'secret_key']
        };
        if (settings.placement) metadata.placement = settings.placement;
        if (settings.observability && typeof settings.observability.enabled === 'boolean') {
            metadata.observability = { enabled: settings.observability.enabled };
            if (typeof settings.observability.head_sampling_rate === 'number') metadata.observability.head_sampling_rate = settings.observability.head_sampling_rate;
        }
        if (settings.limits && typeof settings.limits.cpu_ms === 'number') metadata.limits = { cpu_ms: settings.limits.cpu_ms };
        if (typeof settings.logpush === 'boolean') metadata.logpush = settings.logpush;
        const warning = await acc.putWorkerSafe(name, code, metadata);
        const devSub = await acc.devSubdomain();
        return { name, kind: 'workers', created: false, url: devSub ? `https://${name}.${devSub}/` : '', warning };
    });

    // deploy a relay (new Pages project, or update an existing one)
    if (route === '/api/deploy') {
        const body = await request.json().catch(() => ({}));
        const { readable, info, success, warn, error, complete, close } = rlStream();
        (async () => {
            try {
                const target = rlCleanTarget(body.target);
                const acc = await account(body);
                info(`اکانت: ${acc.email || acc.id}`);
                info(`آدرس مقصد: ${target}`);

                let name, subdomain;
                if (body.mode === 'update') {
                    name = rlPagesName(body.project);
                    let project;
                    try { project = await acc.getPages(name); }
                    catch (e) { throw new Error(`پروژهٔ Pages «${name}» پیدا نشد (${e.message}).`); }
                    subdomain = project?.subdomain ?? `${name}.pages.dev`;
                    info(`پروژهٔ موجود: ${name}`);
                } else {
                    for (let i = 0; i < 5; i++) {
                        const candidate = `relay-${rlRand(8)}`;
                        if (!(await acc.pagesExists(candidate))) { name = candidate; break; }
                    }
                    if (!name) throw new Error('نام آزاد برای پروژه پیدا نشد. دوباره امتحان کن.');
                    subdomain = await acc.createPages(name);
                    success(`پروژهٔ Pages ساخته شد: ${name}`);
                }

                const envErr = await acc.setRelayTarget(name, target);
                if (envErr) warn(`ذخیرهٔ آدرس مقصد در تنظیمات پروژه انجام نشد (${envErr}). رله با همان آدرسِ داخل کد کار می‌کند.`);
                await acc.deployPages(name, rlTemplate(target));
                success('رله دیپلوی شد.');

                const domains = body.mode === 'update' ? ((await acc.getPages(name).catch(() => null))?.domains ?? []) : [];
                complete(JSON.stringify({ name, host: subdomain, url: `https://${subdomain}`, target, domains }));
            } catch (err) {
                error(`دیپلوی انجام نشد: ${err.message ?? err}`);
            } finally {
                close();
            }
        })();
        return new Response(readable, { headers: { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' } });
    }

    // the page itself
    const isPage = request.method === 'GET' && (base ? (p === base || p === base + '/') : (p === '/' || p === '/index.html'));
    if (isPage) {
        return new Response(RL_HTML.replaceAll('%%API%%', base), {
            headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
        });
    }
    return null;
}

export default {
    async fetch(request, env) {
        return (await handleRelay(request, env, '')) ?? new Response('Not found', { status: 404 });
    }
};
