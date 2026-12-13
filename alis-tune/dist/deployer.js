var h={logo:`<svg class="logo" viewBox="0 0 64 64" fill="none" aria-hidden="true">
    <circle cx="32" cy="32" r="30" fill="#08110b" stroke="#65a30d" stroke-width="1.5" stroke-opacity=".7"/>
    <path d="M32 15l13 5.6v10.2C45 40.2 39.4 48.2 32 51 24.6 48.2 19 40.2 19 30.8V20.6L32 15z" stroke="#b5ff4d" stroke-width="3" stroke-linejoin="round"/>
    <path d="M32 23v11m0 0-5-4.2m5 4.2 5-4.2" stroke="#63e6d4" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>
  </svg>`,upload:'<svg class="mi" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20.5v-11"/><path d="m7.6 13.4 4.4-4.4 4.4 4.4"/><path d="M4.5 4.5h15"/></svg>',zip:'<svg class="mi" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3H8.5A2.5 2.5 0 0 0 6 5.5v13A2.5 2.5 0 0 0 8.5 21h7a2.5 2.5 0 0 0 2.5-2.5V6z"/><path d="M15 3v3.4h3"/><path d="M12 7.4v1.3M12 10.4v1.3M12 13.4v1.3M12 16.4v1.3"/></svg>',file:'<svg class="mi" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7.5A2.5 2.5 0 0 0 5 5.5v13A2.5 2.5 0 0 0 7.5 21h9a2.5 2.5 0 0 0 2.5-2.5V8z"/><path d="M14 3v5h5"/><path d="M8.5 13h7M8.5 16.5h4.5"/></svg>',link:'<svg class="mi" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M10.2 6.8 12.6 4.4a4.1 4.1 0 0 1 5.8 5.8l-2.4 2.4"/><path d="M13.8 17.2 11.4 19.6a4.1 4.1 0 0 1-5.8-5.8l2.4-2.4"/><path d="m9.4 14.6 5.2-5.2"/></svg>',github:'<svg class="mi" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M9.4 20.4v-3.1c-2.6.5-3.3-1.2-3.3-1.2-.4-1-1-1.3-1-1.3-.9-.6.1-.6.1-.6 1 .1 1.5 1 1.5 1 .9 1.5 2.3 1.1 2.9.8.1-.6.3-1.1.6-1.3-2.1-.2-4.2-1-4.2-4.6 0-1 .4-1.9 1-2.5-.1-.3-.4-1.2.1-2.5 0 0 .8-.2 2.6 1a8.9 8.9 0 0 1 4.6 0c1.8-1.2 2.6-1 2.6-1 .5 1.3.2 2.2.1 2.5.6.6 1 1.5 1 2.5 0 3.6-2.1 4.4-4.2 4.6.3.3.6.9.6 1.8v2.7"/></svg>',server:'<svg class="mi" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="4" width="17" height="6.4" rx="2"/><rect x="3.5" y="13.6" width="17" height="6.4" rx="2"/><path d="M7 7.2h.01M7 16.8h.01"/></svg>',layers:'<svg class="mi" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="m12 3.5 8.4 4.4L12 12.3 3.6 7.9 12 3.5z"/><path d="m4.6 12.4 7.4 3.9 7.4-3.9"/><path d="m4.6 16.6 7.4 3.9 7.4-3.9"/></svg>',check:'<svg class="mi" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="m4.5 12.5 4.8 4.8L19.5 6.8"/></svg>',close:'<svg class="mi" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="m6 6 12 12"/><path d="m18 6-12 12"/></svg>',refresh:'<svg class="mi" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M20 12a8 8 0 1 1-2.4-5.7"/><path d="M20 4v4.4h-4.4"/></svg>',terminal:'<svg class="mi" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4.5" width="18" height="15" rx="2.6"/><path d="m7.4 9.6 2.6 2.4-2.6 2.4"/><path d="M12.8 14.6h3.8"/></svg>',shield:'<svg class="mi" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 20 6.2v5.4c0 4.9-3.3 8.6-8 10.4-4.7-1.8-8-5.5-8-10.4V6.2L12 3z"/><path d="m8.8 12 2.4 2.4 4-4.4"/></svg>',clock:'<svg class="mi" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.6"/><path d="M12 7.4V12l3.2 2"/></svg>',trash:'<svg class="mi" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 7h15"/><path d="M9.5 7V4.8h5V7"/><path d="M6.5 7l.9 12.2h9.2L17.5 7"/></svg>',copy:'<svg class="mi" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2.4"/><path d="M15.2 6.4V5.6A2.4 2.4 0 0 0 12.8 3.2H6.4A2.4 2.4 0 0 0 4 5.6v6.4a2.4 2.4 0 0 0 2.4 2.4h.8"/></svg>',bolt:'<svg class="mi" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M13.2 2.8 4.8 13.4h5.6l-1.2 7.8 8.8-11h-5.8l1-7.4z"/></svg>',globe:'<svg class="mi" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.8"/><path d="M3.4 12h17.2"/><path d="M12 3.2c2.6 2.4 3.9 5.4 3.9 8.8s-1.3 6.4-3.9 8.8c-2.6-2.4-3.9-5.4-3.9-8.8S9.4 5.6 12 3.2z"/></svg>',key:'<svg class="mi" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="15" r="4"/><path d="m11 12 8-8"/><path d="m16 4 4 4"/><path d="m14 6 4 4"/></svg>',plus:'<svg class="mi" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M12 5v14"/><path d="M5 12h14"/></svg>',external:'<svg class="mi" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 4.5h6v6"/><path d="m19.5 4.5-8 8"/><path d="M18 14v4.2a1.8 1.8 0 0 1-1.8 1.8H5.8A1.8 1.8 0 0 1 4 18.2V7.8A1.8 1.8 0 0 1 5.8 6H10"/></svg>',warning:'<svg class="mi" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.6 21 19.4H3z"/><path d="M12 9.4v4.4"/><path d="M12 17h.01"/></svg>',telegram:'<svg class="mi" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M20.6 4.2 2.9 11.1c-.9.4-.9 1.5.1 1.8l4.3 1.3 1.6 4.9c.3.8 1.3 1 1.8.3l2.3-2.7 4.5 3.3c.7.5 1.7.1 1.9-.8l2.5-13.8c.2-1-.8-1.7-1.3-1.2z"/><path d="m7.3 14.2 10.9-7.4-8.6 8.2"/></svg>',heart:'<svg class="mi" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20.2C7.2 17.4 4 14.3 4 10.7 4 8.1 6 6.2 8.4 6.2c1.5 0 2.8.7 3.6 1.9.8-1.2 2.1-1.9 3.6-1.9C18 6.2 20 8.1 20 10.7c0 3.6-3.2 6.7-8 9.5z"/></svg>'},Se=JSON.stringify(h),Te="https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=%5B%7B%22key%22%3A%22workers_scripts%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22workers_scripts%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22workers_kv_storage%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22workers_kv_storage%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22workers_routes%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22workers_r2%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22workers_r2%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22d1%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22d1%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22page%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22page%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22zone%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22zone_settings%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22zone_settings%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22dns%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22dns%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22ssl_and_certificates%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22cache%22%2C%22type%22%3A%22purge%22%7D%2C%7B%22key%22%3A%22account_settings%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22account_analytics%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22account_api_tokens%22%2C%22type%22%3A%22read%22%7D%5D&accountId=*&zoneId=all&name=";function J({origin:a=""}={}){return`<!DOCTYPE html>
<html lang="fa" dir="rtl">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ALIREZA TUNE — استقرار پنل روی کلادفلر</title>
<meta name="description" content="استقرار پنل و ورکر روی Cloudflare Workers و Pages بدون خطای 1101">
<link rel="icon" href="data:image/svg+xml;utf8,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="30" fill="#05080a" stroke="#a3e635" stroke-width="3"/><path d="M32 15l13 5.6v10.2C45 40.2 39.4 48.2 32 51 24.6 48.2 19 40.2 19 30.8V20.6L32 15z" fill="none" stroke="#b5ff4d" stroke-width="4" stroke-linejoin="round"/><path d="M32 23v11m0 0-5-4.2m5 4.2 5-4.2" fill="none" stroke="#63e6d4" stroke-width="4" stroke-linecap="round"/></svg>')}">
<style>
  :root {
    --bg: #05080a;
    --panel: rgba(9, 15, 13, 0.9);
    --panel-2: rgba(12, 20, 16, 0.86);
    --line: rgba(181, 255, 77, 0.14);
    --line-aqua: rgba(99, 230, 212, 0.26);
    --aqua: #63e6d4;
    --neon: #b5ff4d;
    --danger: #ff6262;
    --warn: #ffce5c;
    --text: #e9f3e2;
    --muted: #85957f;
    --radius: 18px;
    --shadow: 0 24px 60px rgba(0, 0, 0, 0.55);
    --mono: ui-monospace, SFMono-Regular, Menlo, monospace;
    --font: "Vazirmatn", "Segoe UI", Tahoma, system-ui, sans-serif;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; }
  body {
    font-family: var(--font);
    background: var(--bg);
    color: var(--text);
    min-height: 100vh;
    padding-bottom: 40px;
    -webkit-font-smoothing: antialiased;
  }
  body::before {
    content: "";
    position: fixed; inset: 0; z-index: -2;
    background:
      radial-gradient(900px 480px at 82% -8%, rgba(181, 255, 77, 0.12), transparent 65%),
      radial-gradient(760px 440px at 8% 2%, rgba(99, 230, 212, 0.12), transparent 62%),
      linear-gradient(180deg, #060a0b 0%, #040607 100%);
  }
  body::after {
    content: "";
    position: fixed; inset: 0; z-index: -1;
    background-image:
      linear-gradient(rgba(181, 255, 77, 0.035) 1px, transparent 1px),
      linear-gradient(90deg, rgba(181, 255, 77, 0.035) 1px, transparent 1px);
    background-size: 46px 46px;
    mask-image: radial-gradient(circle at 50% 0%, #000 0%, transparent 78%);
    pointer-events: none;
  }
  a { color: var(--aqua); text-decoration: none; }
  .mi { width: 19px; height: 19px; display: inline-block; vertical-align: middle; flex: none; }
  .wrap { max-width: 1120px; margin: 0 auto; padding: 0 18px; }

  header.top {
    position: sticky; top: 0; z-index: 20;
    background: rgba(5, 9, 8, 0.86);
    backdrop-filter: blur(14px);
    border-bottom: 1px solid var(--line);
  }
  .top-inner { display: flex; align-items: center; gap: 12px; padding: 12px 0; }
  .logo { width: 40px; height: 40px; flex: none; animation: float 6s ease-in-out infinite; }
  .brand-name { font-weight: 800; font-size: 1rem; letter-spacing: .6px; background: linear-gradient(90deg, var(--lime, #b5ff4d), var(--aqua, #63e6d4)); -webkit-background-clip: text; background-clip: text; color: transparent; }
  .brand-name span { color: var(--aqua); -webkit-text-fill-color: var(--aqua); }
  .brand-sub { font-size: .68rem; color: var(--muted); }
  .spacer { flex: 1; }
  .chip {
    display: inline-flex; align-items: center; gap: 6px;
    padding: 7px 11px; border-radius: 999px; font-size: .72rem;
    border: 1px solid var(--line-aqua); color: var(--aqua);
    background: rgba(99, 230, 212, 0.08);
  }
  .chip.neon { border-color: var(--line); color: var(--neon); background: rgba(181, 255, 77, 0.08); }
  .icon-btn {
    width: 38px; height: 38px; border-radius: 11px; cursor: pointer;
    display: inline-flex; align-items: center; justify-content: center;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid var(--line); color: var(--text);
    transition: transform .18s ease, background .18s ease, border-color .18s ease, box-shadow .18s ease;
  }
  .icon-btn:hover { transform: translateY(-1px); border-color: var(--line-aqua); box-shadow: 0 10px 24px rgba(99, 230, 212, 0.16); }
  .icon-btn:active { transform: scale(.95); }

  main { padding-top: 20px; display: grid; gap: 16px; }
  .card {
    border-radius: var(--radius);
    border: 1px solid var(--line);
    background: linear-gradient(180deg, rgba(11, 18, 15, 0.96), rgba(7, 12, 10, 0.96));
    box-shadow: var(--shadow);
    overflow: hidden;
  }
  .card-head {
    display: flex; align-items: center; gap: 9px;
    padding: 13px 16px;
    border-bottom: 1px solid var(--line);
    background: linear-gradient(90deg, rgba(99, 230, 212, 0.07), rgba(181, 255, 77, 0.05));
  }
  .card-head b { font-size: .88rem; }
  .card-head .mi { color: var(--aqua); }
  .card-body { padding: 16px; display: grid; gap: 13px; }
  .hint { font-size: .74rem; color: var(--muted); line-height: 1.9; margin: 0; }
  .hint b { color: var(--text); }

  .field { display: grid; gap: 6px; }
  .field label { font-size: .76rem; color: var(--muted); }
  .field input, .field select, .field textarea {
    width: 100%; padding: 10px 12px; border-radius: 11px;
    background: rgba(3, 7, 6, 0.7); color: var(--text);
    border: 1px solid var(--line); font: inherit; font-size: .82rem;
    transition: border-color .18s ease, box-shadow .18s ease;
  }
  .field input:focus, .field select:focus, .field textarea:focus {
    outline: none; border-color: var(--line-aqua); box-shadow: 0 0 0 3px rgba(99, 230, 212, 0.12);
  }
  .row { display: grid; gap: 12px; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); }

  .btn {
    position: relative; overflow: hidden; cursor: pointer;
    display: inline-flex; align-items: center; justify-content: center; gap: 7px;
    padding: 10px 16px; border-radius: 12px; font: inherit; font-size: .8rem;
    border: 1px solid var(--line); background: rgba(255, 255, 255, 0.03); color: var(--text);
    transition: transform .18s ease, box-shadow .18s ease, background .18s ease;
  }
  .btn:hover { transform: translateY(-1px); }
  .btn:active { transform: scale(.98); }
  .btn.primary {
    border-color: transparent; color: #04120d; font-weight: 700;
    background: linear-gradient(120deg, var(--aqua), var(--neon));
    box-shadow: 0 14px 34px rgba(99, 230, 212, 0.28);
  }
  .btn.ghost { color: var(--muted); }
  .btn.danger { color: var(--danger); border-color: rgba(255, 98, 98, 0.3); }
  .btn.neon { text-decoration: none; color: var(--neon); border-color: rgba(181, 255, 77, 0.42); background: rgba(181, 255, 77, 0.08); }
  .btn.neon:hover { color: #04120d; border-color: transparent; background: linear-gradient(120deg, var(--neon), var(--aqua)); }
  .btn:disabled { opacity: .55; cursor: not-allowed; transform: none; }
  .btn .mi { width: 16px; height: 16px; }

  .tabs { display: flex; gap: 7px; flex-wrap: wrap; }
  .tab {
    cursor: pointer; border: 1px solid var(--line); background: rgba(99, 230, 212, 0.05);
    color: var(--muted); border-radius: 999px; padding: 8px 14px; font: inherit; font-size: .77rem;
    display: inline-flex; align-items: center; gap: 6px;
    transition: all .18s ease;
  }
  .tab:hover { color: #eafffb; background: rgba(99, 230, 212, 0.12); transform: translateY(-1px); }
  .tab.is-active {
    color: #04120d; font-weight: 700; border-color: transparent;
    background: linear-gradient(120deg, var(--aqua), var(--neon));
    box-shadow: 0 10px 26px rgba(99, 230, 212, 0.3);
  }
  .pane { display: none; }
  .pane.is-active { display: grid; gap: 12px; animation: pane .34s ease both; }

  .drop {
    border: 1.5px dashed rgba(99, 230, 212, 0.35);
    border-radius: 16px; padding: 28px 16px; text-align: center;
    background: rgba(99, 230, 212, 0.04); cursor: pointer;
    transition: all .2s ease;
  }
  .drop:hover, .drop.is-over {
    border-color: var(--aqua); background: rgba(99, 230, 212, 0.1);
    box-shadow: inset 0 0 40px rgba(99, 230, 212, 0.08);
  }
  .drop .mi { width: 30px; height: 30px; color: var(--aqua); }
  .drop b { display: block; margin-top: 8px; font-size: .85rem; }
  .drop small { color: var(--muted); font-size: .72rem; }

  .preview-grid { display: grid; gap: 10px; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); }
  .kv {
    border: 1px solid var(--line); border-radius: 12px; padding: 9px 11px;
    background: rgba(99, 230, 212, 0.04);
  }
  .kv span { display: block; font-size: .68rem; color: var(--muted); }
  .kv b { font-size: .84rem; word-break: break-all; }
  .warn-list { margin: 0; padding-inline-start: 18px; color: var(--warn); font-size: .76rem; line-height: 1.9; }
  .ok-line { color: var(--neon); font-size: .78rem; display: flex; align-items: center; gap: 6px; }

  .console {
    font-family: var(--mono); font-size: .75rem; direction: ltr; text-align: left;
    background: #040807; border: 1px solid var(--line); border-radius: 14px;
    padding: 12px; max-height: 340px; overflow-y: auto; display: grid; gap: 5px;
    min-height: 90px;
  }
  .log { display: flex; gap: 8px; align-items: flex-start; animation: lineIn .3s ease both; }
  .log i { flex: none; width: 7px; height: 7px; border-radius: 50%; margin-top: 6px; background: var(--muted); }
  .log.step i { background: var(--aqua); box-shadow: 0 0 10px var(--aqua); }
  .log.ok i { background: var(--neon); box-shadow: 0 0 10px var(--neon); }
  .log.warn i { background: var(--warn); }
  .log.err i { background: var(--danger); }
  .log span { direction: rtl; text-align: right; color: #cfe6da; line-height: 1.8; }
  .console .idle { color: var(--muted); direction: rtl; text-align: right; }

  .result {
    border-radius: 16px; padding: 14px;
    border: 1px solid rgba(181, 255, 77, 0.32);
    background: linear-gradient(120deg, rgba(99, 230, 212, 0.1), rgba(181, 255, 77, 0.08));
    display: grid; gap: 10px;
  }
  .result.bad { border-color: rgba(255, 98, 98, 0.34); background: rgba(255, 98, 98, 0.07); }
  .url-box {
    font-family: var(--mono); font-size: .76rem; direction: ltr;
    background: rgba(0, 0, 0, 0.4); border: 1px solid var(--line);
    border-radius: 10px; padding: 8px 10px; word-break: break-all;
  }

  table.hist { width: 100%; border-collapse: collapse; font-size: .76rem; }
  table.hist th, table.hist td { padding: 9px 8px; text-align: right; border-bottom: 1px solid var(--line); }
  table.hist th { color: var(--muted); font-weight: 500; font-size: .7rem; }
  table.hist td.mono { font-family: var(--mono); direction: ltr; text-align: left; font-size: .72rem; }
  .empty { color: var(--muted); font-size: .78rem; text-align: center; padding: 18px 0; }

  .modal { position: fixed; inset: 0; z-index: 90; display: none; align-items: center; justify-content: center; padding: 16px; background: rgba(2, 5, 4, 0.74); backdrop-filter: blur(6px); }
  .modal.is-open { display: flex; animation: fade .3s ease both; }
  .modal-card {
    width: min(560px, 100%); border-radius: var(--radius);
    border: 1px solid var(--line-aqua); background: #070d0b; box-shadow: var(--shadow);
    overflow: hidden; animation: rise .5s cubic-bezier(.2,.85,.25,1) both;
    max-height: 92vh; display: flex; flex-direction: column;
  }
  .modal-head { display: flex; align-items: center; justify-content: space-between; padding: 13px 15px; border-bottom: 1px solid var(--line); }
  .modal-head b { display: flex; align-items: center; gap: 8px; font-size: .87rem; }
  .modal-foot { padding: 12px 15px; border-top: 1px solid var(--line); display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }

  .help-card { width: min(880px, 100%); border-color: rgba(99, 230, 212, 0.36); background: radial-gradient(800px 360px at 10% -10%, rgba(99,230,212,.15), transparent 62%), #070d0b; }
  .help-tabs { display: flex; gap: 6px; padding: 11px 15px 0; overflow-x: auto; }
  .help-tab { flex: none; cursor: pointer; border: 1px solid var(--line-aqua); background: rgba(99, 230, 212, 0.06); color: var(--muted); border-radius: 999px; padding: 6px 12px; font: inherit; font-size: .73rem; transition: all .18s ease; }
  .help-tab:hover { color: #eafffb; transform: translateY(-1px); }
  .help-tab.is-active { color: #04120d; font-weight: 700; border-color: transparent; background: linear-gradient(120deg, var(--aqua), var(--neon)); }
  .help-body { padding: 13px 16px 8px; overflow-y: auto; }
  .help-pane { display: none; }
  .help-pane.is-active { display: block; animation: pane .32s ease both; }
  .help-pane h4 { margin: 0 0 7px; font-size: .84rem; color: #cffcf6; display: flex; align-items: center; gap: 7px; }
  .help-pane p { margin: 0 0 10px; color: var(--muted); font-size: .78rem; line-height: 1.95; }
  .help-pane ul { margin: 0 0 12px; padding-inline-start: 17px; color: var(--muted); font-size: .77rem; line-height: 1.95; }
  .help-pane li::marker { color: var(--aqua); }
  .kbd { font-family: var(--mono); font-size: .72rem; direction: ltr; display: inline-block; padding: 1px 6px; border-radius: 6px; color: var(--neon); background: rgba(181, 255, 77, 0.1); border: 1px solid rgba(181, 255, 77, 0.25); }
  .foot { display: flex; align-items: center; gap: 9px; flex-wrap: wrap; margin-top: 8px; padding: 16px 0 24px; border-top: 1px solid var(--line); color: var(--muted); font-size: .76rem; }
  .foot-link { display: inline-flex; align-items: center; gap: 7px; padding: 7px 13px; border-radius: 999px; border: 1px solid var(--line-aqua); background: rgba(99, 230, 212, 0.05); color: #d8fffa; text-decoration: none; transition: all .18s ease; }
  .foot-link:hover { border-color: var(--aqua); color: #04120d; background: linear-gradient(120deg, var(--aqua), var(--neon)); transform: translateY(-1px); }
  .foot-link svg { width: 15px; height: 15px; }
  .foot-note { margin-inline-start: auto; font-size: .72rem; }
  .help-check { display: flex; align-items: center; gap: 7px; color: var(--muted); font-size: .73rem; margin-inline-start: auto; cursor: pointer; }
  .help-check input { accent-color: var(--aqua); }

  .toast {
    position: fixed; bottom: 18px; left: 50%; transform: translate(-50%, 20px);
    background: #081210; border: 1px solid var(--line-aqua); color: var(--text);
    padding: 10px 16px; border-radius: 12px; font-size: .8rem; z-index: 120;
    opacity: 0; pointer-events: none; transition: all .25s ease;
    box-shadow: var(--shadow); max-width: 90vw;
  }
  .toast.show { opacity: 1; transform: translate(-50%, 0); }
  .toast.err { border-color: rgba(255, 98, 98, 0.5); color: #ffd9d9; }

  .ripple { position: absolute; width: 120px; height: 120px; margin: -60px 0 0 -60px; border-radius: 50%; pointer-events: none; background: radial-gradient(circle, rgba(99, 230, 212, 0.5), transparent 70%); animation: rip .6s ease-out forwards; }

  @keyframes float { 0%,100% { transform: translateY(0); } 50% { transform: translateY(-3px); } }
  @keyframes fade { from { opacity: 0; } to { opacity: 1; } }
  @keyframes rise { from { opacity: 0; transform: translateY(26px) scale(.96); } to { opacity: 1; transform: none; } }
  @keyframes pane { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: none; } }
  @keyframes lineIn { from { opacity: 0; transform: translateX(-6px); } to { opacity: 1; transform: none; } }
  @keyframes rip { from { opacity: .8; transform: scale(.2); } to { opacity: 0; transform: scale(1.6); } }

  @media (max-width: 640px) {
    .brand-sub, .chip.hide-sm { display: none; }
    .card-body { padding: 13px; }
    table.hist th:nth-child(3), table.hist td:nth-child(3) { display: none; }
  }
  @media (prefers-reduced-motion: reduce) {
    * { animation-duration: .001s !important; transition-duration: .001s !important; }
  }
</style>
</head>
<body>
  <header class="top">
    <div class="wrap top-inner">
      ${h.logo}
      <div>
        <div class="brand-name">ALIREZA<span>TUNE</span></div>
        <div class="brand-sub">استقرار پنل روی Workers و Pages — بدون ۱۱۰۱</div>
      </div>
      <div class="spacer"></div>
      <span class="chip hide-sm" id="accountChip">${h.server} حساب انتخاب نشده</span>
      <button class="icon-btn" id="helpBtn" type="button" title="راهنمای کامل" aria-label="راهنما">${h.shield}</button>
    </div>
  </header>

  <div class="wrap">
    <main>
      <section class="card">
        <div class="card-head">${h.key} <b>توکن کلادفلر</b><span class="spacer"></span><span class="chip neon" id="tokenState">${h.shield} ذخیره نشده</span></div>
        <div class="card-body">
          <p class="hint">توکن API با دسترسی <b>Workers Scripts:Edit</b>، <b>Pages:Edit</b>، <b>KV:Edit</b> و در صورت نیاز <b>D1:Edit</b>. این ابزار هیچ سکرت یا کلیدی روی سرور ندارد: توکن هر کاربر فقط در حافظهٔ همان تب می‌ماند و در هیچ جایی ذخیره نمی‌شود؛ برای همین هر تعداد کاربر می‌تواند هم‌زمان از یک استقرار استفاده کند.</p>
          <div class="row">
            <div class="field" style="flex:1">
              <label for="token">API Token</label>
              <input id="token" type="password" placeholder="cf_..." autocomplete="off" spellcheck="false">
            </div>
            <div class="field">
              <label for="account">حساب</label>
              <select id="account"><option value="">— ابتدا توکن را وارد کن —</option></select>
            </div>
          </div>
          <div class="row">
            <button class="btn" type="button" id="loadAccounts">${h.refresh} دریافت حساب‌ها</button>
            <button class="btn ghost" type="button" id="clearToken">${h.close} پاک کردن توکن</button>
            <a class="btn neon" id="tokenTemplate" href="${Te}" target="_blank" rel="noopener noreferrer">${h.key} ساخت خودکار توکن</a>
          </div>
        </div>
      </section>

      <section class="card">
        <div class="card-head">${h.upload} <b>منبع پروژه</b><span class="spacer"></span><span class="chip" id="sourceChip">${h.layers} —</span></div>
        <div class="card-body">
          <div class="tabs" id="sourceTabs">
            <button class="tab is-active" type="button" data-src="zip">${h.zip} زیپ پروژه</button>
            <button class="tab" type="button" data-src="file">${h.file} فایل ورکر</button>
            <button class="tab" type="button" data-src="url">${h.globe} آدرس آنلاین</button>
            <button class="tab" type="button" data-src="github">${h.github} گیت‌هاب</button>
          </div>

          <div class="pane is-active" data-pane="zip">
            <div class="drop" id="dropZip">
              ${h.zip}
              <b>زیپ پروژه را این‌جا رها کن</b>
              <small>یا کلیک کن — سقف ۱۲ مگابایت</small>
            </div>
            <input type="file" id="fileZip" accept=".zip" hidden>
          </div>

          <div class="pane" data-pane="file">
            <div class="drop" id="dropFile">
              ${h.file}
              <b>فایل ورکر را انتخاب کن</b>
              <small>worker.js / _worker.js / index.mjs</small>
            </div>
            <input type="file" id="fileJs" accept=".js,.mjs,.cjs,.txt" hidden>
          </div>

          <div class="pane" data-pane="url">
            <div class="field">
              <label for="urlInput">آدرس فایل یا زیپ</label>
              <input id="urlInput" type="url" placeholder="https://raw.githubusercontent.com/user/repo/main/worker.js">
            </div>
            <p class="hint">آدرس‌های خصوصی مثل <span class="kbd">localhost</span> و <span class="kbd">192.168.*</span> رد می‌شوند.</p>
          </div>

          <div class="pane" data-pane="github">
            <div class="row">
              <div class="field">
                <label for="repoInput">مخزن</label>
                <input id="repoInput" type="text" placeholder="owner/repo یا https://github.com/owner/repo">
              </div>
              <div class="field">
                <label for="branchInput">برنچ</label>
                <input id="branchInput" type="text" placeholder="main (خالی = پیش‌فرض)">
              </div>
            </div>
            <div class="field">
              <label for="ghToken">توکن گیت‌هاب (فقط برای مخزن خصوصی)</label>
              <input id="ghToken" type="password" placeholder="ghp_..." autocomplete="off">
            </div>
          </div>
        </div>
      </section>

      <section class="card">
        <div class="card-head">${h.radar||h.layers} <b>پیش‌نمایش تشخیص</b><span class="spacer"></span><button class="btn" type="button" id="inspectBtn">${h.layers} تحلیل پروژه</button></div>
        <div class="card-body" id="previewBody">
          <p class="hint" id="previewEmpty">هنوز چیزی تحلیل نشده. منبع را انتخاب کن و «تحلیل پروژه» را بزن.</p>
          <div id="previewContent" hidden>
            <div class="preview-grid" id="previewGrid"></div>
            <ul class="warn-list" id="previewWarnings"></ul>
          </div>
        </div>
      </section>

      <section class="card">
        <div class="card-head">${h.bolt} <b>تنظیمات استقرار</b></div>
        <div class="card-body">
          <div class="row">
            <div class="field">
              <label for="nameInput">نام اسکریپت / پروژه</label>
              <input id="nameInput" type="text" placeholder="my-panel">
            </div>
            <div class="field">
              <label for="modeSelect">مقصد</label>
              <select id="modeSelect">
                <option value="worker">Cloudflare Workers</option>
                <option value="pages">Cloudflare Pages</option>
              </select>
            </div>
            <div class="field">
              <label for="compatInput">compatibility_date</label>
              <input id="compatInput" type="text" value="2024-11-06">
            </div>
          </div>
          <label class="ok-line" style="cursor:pointer">
            <input type="checkbox" id="createD1"> ساخت خودکار دیتابیس D1 + اجرای schema.sql (اگر پروژه داشته باشد)
          </label>
          <label class="ok-line" style="cursor:pointer">
            <input type="checkbox" id="createKV"> ساخت یا وصل کردن فضای KV (binding با نام KV)
          </label>
          <div class="row" id="kvRow" hidden>
            <div class="field">
              <label for="kvSelect">فضای KV موجود</label>
              <select id="kvSelect"><option value="">— ساخت فضای جدید —</option></select>
            </div>
            <div class="field">
              <label for="kvNameInput">نام فضای جدید (اگر ساخت را انتخاب کردی)</label>
              <input id="kvNameInput" type="text" placeholder="my-panel-kv">
            </div>
          </div>
          <label class="ok-line" style="cursor:pointer">
            <input type="checkbox" id="obfuscate" checked> مبهم‌سازی منحصربه‌فرد این استقرار (بذر تصادفی + اثر انگشت)
          </label>
          <button class="btn primary" type="button" id="deployBtn">${h.bolt} استقرار روی کلادفلر</button>
        </div>
      </section>

      <section class="card">
        <div class="card-head">${h.terminal} <b>کنسول استقرار</b><span class="spacer"></span><span class="chip" id="deployState">آماده</span></div>
        <div class="card-body">
          <div class="console" id="console"><span class="idle">در انتظار شروع استقرار…</span></div>
          <div id="resultBox" hidden></div>
        </div>
      </section>

      <section class="card">
        <div class="card-head">${h.clock} <b>تاریخچهٔ این مرورگر</b><span class="spacer"></span><button class="btn ghost" type="button" id="clearHistory">${h.trash} پاک کردن</button></div>
        <div class="card-body">
          <table class="hist">
            <thead><tr><th>نام</th><th>مقصد</th><th>آدرس</th><th>زمان</th><th></th></tr></thead>
            <tbody id="historyBody"><tr><td colspan="5" class="empty">هنوز استقراری ثبت نشده</td></tr></tbody>
          </table>
        </div>
      </section>
    </main>

    <footer class="foot">
      <a class="foot-link" href="https://t.me/aaaaaaa" target="_blank" rel="noopener noreferrer">${h.telegram} کانال پشتیبانی</a>
      <span class="foot-note">بدون سکرت سرور · بدون دیتابیس · توکن فقط در همین تب</span>
    </footer>
  </div>

  <div class="modal" id="helpModal" role="dialog" aria-modal="true">
    <div class="modal-card help-card">
      <div class="modal-head"><b>${h.shield} راهنمای استقراردهنده</b><button class="icon-btn" type="button" data-close="helpModal">${h.close}</button></div>
      <div class="help-tabs">
        <button class="help-tab is-active" type="button" data-help="start">شروع سریع</button>
        <button class="help-tab" type="button" data-help="source">منابع</button>
        <button class="help-tab" type="button" data-help="detect">تشخیص</button>
        <button class="help-tab" type="button" data-help="deploy">استقرار</button>
        <button class="help-tab" type="button" data-help="err1101">خطای ۱۱۰۱</button>
        <button class="help-tab" type="button" data-help="d1">دیتابیس D1</button>
        <button class="help-tab" type="button" data-help="fix">عیب‌یابی</button>
      </div>
      <div class="help-body">
        <section class="help-pane is-active" data-help-pane="start">
          <h4>${h.bolt} سه قدم تا پنل زنده</h4>
          <ul>
            <li>دکمهٔ «ساخت خودکار توکن» را بزن؛ توکن با مجوزهای لازم از پیش انتخاب شده ساخته می‌شود. آن را کپی کن و در فیلد API Token بگذار، بعد «دریافت حساب‌ها» را بزن.</li>
            <li>منبع پروژه را انتخاب کن (زیپ، فایل، آدرس یا گیت‌هاب) و «تحلیل پروژه» را بزن.</li>
            <li>نام و مقصد را تأیید کن و «استقرار» را بزن؛ آدرس نهایی پایین کنسول می‌آید.</li>
          </ul>
          <p>این ابزار هیچ سکرت یا کلیدی روی سرور ندارد و هیچ توکنی را ذخیره نمی‌کند؛ با بستن تب، همه‌چیز از حافظه پاک می‌شود. می‌توانی همین لینک را به هر تعداد نفر بدهی؛ هر کس با توکن خودش مستقل کار می‌کند.</p>
        </section>
        <section class="help-pane" data-help-pane="source">
          <h4>${h.layers} چه چیزی می‌توانی بدهی</h4>
          <ul>
            <li><b>زیپ:</b> کل پروژه؛ فایل ورکر خودکار پیدا می‌شود.</li>
            <li><b>فایل:</b> یک <span class="kbd">worker.js</span> یا <span class="kbd">_worker.js</span>.</li>
            <li><b>آدرس:</b> لینک خام فایل یا زیپ (مثل raw.githubusercontent.com).</li>
            <li><b>گیت‌هاب:</b> <span class="kbd">owner/repo</span> + برنچ؛ برای مخزن خصوصی توکن گیت‌هاب بده.</li>
          </ul>
        </section>
        <section class="help-pane" data-help-pane="detect">
          <h4>${h.copy} تشخیص خودکار</h4>
          <ul>
            <li><b>wrangler.toml:</b> نام، فایل اصلی و bindingها خوانده می‌شوند.</li>
            <li><b>_worker.js:</b> پروژهٔ Pages با Functions.</li>
            <li><b>index.html:</b> پروژهٔ استاتیک Pages.</li>
            <li><b>export default:</b> ورکر ماژولار؛ <b>addEventListener</b>: ورکر کلاسیک.</li>
          </ul>
          <p>هر تشخیص همراه هشدارهایش نشان داده می‌شود؛ اگر ورودی اشتباه بود، در فیلد نام/فایل اصلاح کن.</p>
        </section>
        <section class="help-pane" data-help-pane="deploy">
          <h4>${h.server} پشت صحنهٔ استقرار</h4>
          <ul>
            <li>نسخهٔ فعال پیش از هر استقرار نوسازی می‌شود تا نسخهٔ ناسالم باقی نماند.</li>
            <li>metadata و ماژول‌ها یک‌جا و با نوع محتوای درست آپلود می‌شوند.</li>
            <li>آدرس <span class="kbd">workers.dev</span> فعال و چند بار تست سلامت می‌شود.</li>
            <li>اگر پاسخ سالم نبود، استقرار یک‌بار به‌صورت خودکار تکرار می‌شود.</li>
            <li>هر استقرار با بذر تصادفی مهر می‌خورد، کد مردهٔ یکتا می‌گیرد و یک <span class="kbd">fingerprint</span> دارد؛ دو استقرار از یک پروژه خروجی یکسان ندارند.</li>
          </ul>
        </section>
        <section class="help-pane" data-help-pane="err1101">
          <h4>${h.warning} چرا ۱۱۰۱ می‌گیریم</h4>
          <ul>
            <li><span class="kbd">main_module</span> با نام فایل ماژول هم‌خوان نیست.</li>
            <li><b>binding معیوب:</b> شناسهٔ D1 ناموجود یا KV بدون namespace.</li>
            <li><span class="kbd">compatibility_date</span> نامعتبر.</li>
          </ul>
          <p>این ابزار همهٔ این موارد را پیش از استقرار بررسی می‌کند و بعد از آپلود، سلامت آدرس را چند بار می‌سنجد.</p>
        </section>
        <section class="help-pane" data-help-pane="d1">
          <h4>${h.layers} دیتابیس D1 و فضای KV</h4>
          <ul>
            <li>تیک «ساخت خودکار D1» را بزن تا دیتابیس با نام پروژه ساخته شود.</li>
            <li>اگر فایل <span class="kbd">schema.sql</span> کنار پروژه باشد، خودکار اجرا می‌شود.</li>
            <li>binding با نام <span class="kbd">DB</span> به اسکریپت وصل می‌شود.</li>
            <li><b>KV:</b> با تیک «ساخت یا وصل کردن KV» می‌توانی فضای موجود را انتخاب کنی یا فضای تازه بسازی؛ binding با نام <span class="kbd">KV</span> وصل می‌شود.</li>
            <li>bindingهای KV یا D1 بدون شناسه، رایج‌ترین دلیل خطای ۱۱۰۱ هستند.</li>
          </ul>
        </section>
        <section class="help-pane" data-help-pane="fix">
          <h4>${h.terminal} عیب‌یابی سریع</h4>
          <ul>
            <li><b>۱۰۰۰۷:</b> توکن به حساب دسترسی ندارد؛ حساب را دوباره انتخاب کن.</li>
            <li><b>۱۰۰۲۱:</b> نام تکراری است؛ نام دیگری بگذار یا حذفش کن.</li>
            <li><b>آدرس بالا نمی‌آید:</b> ۱۰ ثانیه صبر و «تست دوباره» بزن.</li>
            <li><b>صفحهٔ سفید:</b> ورودی اشتباه است؛ فایل ورکر را دستی انتخاب کن.</li>
          </ul>
        </section>
      </div>
      <div class="modal-foot">
        <button class="btn primary" type="button" data-close="helpModal">${h.check} فهمیدم</button>
        <a class="btn ghost" href="https://t.me/aaaaaaa" target="_blank" rel="noopener noreferrer">${h.telegram} پشتیبانی</a>
        <label class="help-check"><input type="checkbox" id="helpNoAuto"> دیگر خودکار باز نشود</label>
      </div>
    </div>
  </div>

  <div class="modal" id="confirmModal" role="dialog" aria-modal="true">
    <div class="modal-card">
      <div class="modal-head"><b>${h.warning} تأیید حذف</b><button class="icon-btn" type="button" data-close="confirmModal">${h.close}</button></div>
      <div class="card-body" style="padding:15px"><p class="hint" id="confirmText">مطمئنی؟</p></div>
      <div class="modal-foot">
        <button class="btn danger" type="button" id="confirmYes">${h.trash} حذف کن</button>
        <button class="btn ghost" type="button" data-close="confirmModal">انصراف</button>
      </div>
    </div>
  </div>

  <div class="toast" id="toast"></div>

<script>
  var ICO = ${Se};
  var ORIGIN = ${JSON.stringify(a)};
  var state = { token: '', accounts: [], accountId: '', sourceTab: 'zip', source: null, detection: null, busy: false, pendingDelete: null };

  function $(id) { return document.getElementById(id); }
  // random token name so the user never has to type one on Cloudflare's page: regenerated on every click
  function randomTokenName() {
    var charset = 'abcdefghijklmnopqrstuvwxyz0123456789', s = '';
    for (var i = 0; i < 12; i++) s += charset[Math.floor(Math.random() * charset.length)];
    return s;
  }
  (function () {
    var tokenLink = $('tokenTemplate');
    if (!tokenLink) return;
    var base = tokenLink.getAttribute('href');
    tokenLink.href = base + encodeURIComponent(randomTokenName());
    tokenLink.addEventListener('click', function () {
      tokenLink.href = base + encodeURIComponent(randomTokenName());
    });
  })();
  function toast(text, kind) {
    var t = $('toast');
    t.textContent = text;
    t.className = 'toast show' + (kind === 'err' ? ' err' : '');
    clearTimeout(t._t);
    t._t = setTimeout(function () { t.className = 'toast'; }, 3200);
  }
  function api(path, body, method) {
    var headers = { 'Content-Type': 'application/json' };
    if (state.token) headers['x-cf-token'] = state.token;
    if (state.accountId) headers['x-cf-account'] = state.accountId;
    return fetch(path, { method: method || (body ? 'POST' : 'GET'), headers: headers, body: body ? JSON.stringify(body) : undefined })
      .then(function (res) { return res.json(); });
  }
  function saveToken() {
    try { sessionStorage.setItem('cfd_token', state.token); } catch (e) {}
    $('tokenState').textContent = state.token ? 'در حافظهٔ این تب' : 'ذخیره نشده';
  }
  function loadToken() {
    try { state.token = sessionStorage.getItem('cfd_token') || ''; } catch (e) { state.token = ''; }
    $('token').value = state.token;
    saveToken();
  }

  // ——— تب‌های منبع ———
  function setSourceTab(name) {
    state.sourceTab = name;
    document.querySelectorAll('[data-src]').forEach(function (b) { b.classList.toggle('is-active', b.getAttribute('data-src') === name); });
    document.querySelectorAll('.pane').forEach(function (p) { p.classList.toggle('is-active', p.getAttribute('data-pane') === name); });
  }
  document.querySelectorAll('[data-src]').forEach(function (b) {
    b.addEventListener('click', function () { setSourceTab(b.getAttribute('data-src')); });
  });

  function readFile(file, asText) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(reader.result); };
      reader.onerror = function () { reject(new Error('خواندن فایل ناموفق بود')); };
      if (asText) reader.readAsText(file, 'utf-8'); else reader.readAsDataURL(file);
    });
  }

  function prepareZip(file) {
    if (!file) return;
    if (file.size > 12 * 1024 * 1024) return toast('حجم زیپ بیشتر از ۱۲ مگابایت است', 'err');
    readFile(file, false).then(function (dataUrl) {
      state.source = { type: 'zip', name: file.name, base64: String(dataUrl).split(',')[1] || '' };
      $('sourceChip').textContent = file.name + ' · ' + Math.round(file.size / 1024) + ' KB';
      toast('زیپ آماده شد؛ حالا «تحلیل پروژه» را بزن');
    }).catch(function () { toast('خواندن زیپ ناموفق بود', 'err'); });
  }
  function prepareFile(file) {
    if (!file) return;
    readFile(file, true).then(function (text) {
      state.source = { type: 'text', name: file.name, content: text };
      $('sourceChip').textContent = file.name + ' · ' + Math.round(file.size / 1024) + ' KB';
      toast('فایل آماده شد؛ حالا «تحلیل پروژه» را بزن');
    }).catch(function () { toast('خواندن فایل ناموفق بود', 'err'); });
  }

  ['dropZip', 'fileZip'].forEach(function (id) {
    var el = $(id);
    if (id === 'dropZip') {
      el.addEventListener('click', function () { $('fileZip').click(); });
      ['dragenter', 'dragover'].forEach(function (ev) { el.addEventListener(ev, function (e) { e.preventDefault(); el.classList.add('is-over'); }); });
      ['dragleave', 'drop'].forEach(function (ev) { el.addEventListener(ev, function (e) { e.preventDefault(); el.classList.remove('is-over'); }); });
      el.addEventListener('drop', function (e) { prepareZip(e.dataTransfer.files[0]); });
    } else {
      el.addEventListener('change', function () { prepareZip(el.files[0]); });
    }
  });
  $('dropFile').addEventListener('click', function () { $('fileJs').click(); });
  $('fileJs').addEventListener('change', function () { prepareFile($('fileJs').files[0]); });
  $('dropFile').addEventListener('dragover', function (e) { e.preventDefault(); $('dropFile').classList.add('is-over'); });
  $('dropFile').addEventListener('dragleave', function () { $('dropFile').classList.remove('is-over'); });
  $('dropFile').addEventListener('drop', function (e) { e.preventDefault(); $('dropFile').classList.remove('is-over'); prepareFile(e.dataTransfer.files[0]); });

  function currentSource() {
    if (state.sourceTab === 'url') {
      var url = $('urlInput').value.trim();
      if (!url) { toast('آدرس را وارد کن', 'err'); return null; }
      return { type: 'url', url: url };
    }
    if (state.sourceTab === 'github') {
      var repo = $('repoInput').value.trim();
      if (!repo) { toast('مخزن را وارد کن', 'err'); return null; }
      return { type: 'github', repo: repo, branch: $('branchInput').value.trim(), token: $('ghToken').value.trim() };
    }
    if (!state.source) { toast('اول فایل یا زیپ را انتخاب کن', 'err'); return null; }
    return state.source;
  }

  // ——— تحلیل ———
  $('inspectBtn').addEventListener('click', function () {
    var source = currentSource();
    if (!source) return;
    $('inspectBtn').disabled = true;
    $('previewEmpty').textContent = 'در حال خواندن و تحلیل…';
    api('/api/inspect', { source: source, options: { name: $('nameInput').value.trim() } })
      .then(function (data) {
        if (!data.success) throw new Error(data.message || 'تحلیل ناموفق بود');
        state.detection = data.detection;
        $('nameInput').value = data.detection.name;
        $('compatInput').value = data.detection.compatibilityDate || '2024-11-06';
        $('modeSelect').value = data.detection.mode;
        $('previewEmpty').hidden = true;
        $('previewContent').hidden = false;
        var grid = $('previewGrid');
        grid.innerHTML = '';
        var items = [
          ['نوع', data.detection.kind],
          ['مقصد', data.detection.mode === 'pages' ? 'Pages' : 'Workers'],
          ['فایل ورودی', data.detection.mainFile || 'استاتیک'],
          ['تعداد فایل', data.detection.fileCount],
          ['حجم', Math.round(data.detection.sizeBytes / 1024) + ' KB'],
          ['منبع', data.origin],
          ['schema.sql', data.detection.hasSchema ? 'دارد' : 'ندارد'],
          ['binding', (data.detection.bindings || []).map(function (b) { return b.name; }).join('، ') || '—']
        ];
        items.forEach(function (pair) {
          var box = document.createElement('div');
          box.className = 'kv';
          var s = document.createElement('span'); s.textContent = pair[0];
          var b = document.createElement('b'); b.textContent = String(pair[1]);
          box.appendChild(s); box.appendChild(b);
          grid.appendChild(box);
        });
        var list = $('previewWarnings');
        list.innerHTML = '';
        (data.detection.warnings || []).forEach(function (w) {
          var li = document.createElement('li'); li.textContent = w; list.appendChild(li);
        });
        toast('تحلیل کامل شد');
      })
      .catch(function (err) { $('previewEmpty').hidden = false; $('previewEmpty').textContent = err.message; toast(err.message, 'err'); })
      .then(function () { $('inspectBtn').disabled = false; });
  });

  // ——— کنسول ———
  function logLine(level, text, delay) {
    var box = $('console');
    if (box.querySelector('.idle')) box.innerHTML = '';
    setTimeout(function () {
      var line = document.createElement('div');
      line.className = 'log ' + level;
      var dot = document.createElement('i');
      var span = document.createElement('span');
      span.textContent = text;
      line.appendChild(dot); line.appendChild(span);
      box.appendChild(line);
      box.scrollTop = box.scrollHeight;
    }, delay || 0);
  }

  function pollHealth(url, attempt) {
    attempt = attempt || 0;
    if (attempt > 11) {
      $('deployState').textContent = 'در حال انتشار';
      return logLine('warn', 'آدرس هنوز آماده نشده؛ چند ثانیه بعد صفحه را دوباره باز کن');
    }
    setTimeout(function () {
      api('/api/health', { url: url }).then(function (res) {
        if (res && res.success && res.health && res.health.ok) {
          logLine('ok', 'پنل آنلاین شد (HTTP ' + res.health.status + ')');
          $('deployState').textContent = 'آنلاین';
          return;
        }
        logLine('step', 'در حال انتشار… (تلاش ' + (attempt + 1) + ')');
        pollHealth(url, attempt + 1);
      }).catch(function () { pollHealth(url, attempt + 1); });
    }, 5000);
  }

  function renderResult(data) {
    var box = $('resultBox');
    box.hidden = false;
    box.innerHTML = '';
    var wrap = document.createElement('div');
    wrap.className = 'result' + (data.success ? '' : ' bad');
    var title = document.createElement('div');
    title.className = 'ok-line';
    title.textContent = data.message || (data.success ? 'موفق' : 'ناموفق');
    wrap.appendChild(title);
    if (data.fingerprint) {
      var fp = document.createElement('div');
      fp.className = 'hint';
      fp.style.fontFamily = 'var(--mono)';
      fp.style.direction = 'ltr';
      fp.style.textAlign = 'left';
      fp.textContent = 'fingerprint: ' + data.fingerprint;
      wrap.appendChild(fp);
    }
    if (data.url) {
      var urlBox = document.createElement('div');
      urlBox.className = 'url-box';
      urlBox.textContent = data.url;
      wrap.appendChild(urlBox);
      var acts = document.createElement('div');
      acts.style.display = 'flex';
      acts.style.gap = '8px';
      acts.style.flexWrap = 'wrap';
      var open = document.createElement('a');
      open.className = 'btn primary'; open.href = data.url; open.target = '_blank'; open.rel = 'noopener';
      open.innerHTML = ICO.external + ' باز کردن پنل';
      var copy = document.createElement('button');
      copy.className = 'btn'; copy.type = 'button'; copy.innerHTML = ICO.copy + ' کپی آدرس';
      copy.addEventListener('click', function () { navigator.clipboard.writeText(data.url).then(function () { toast('کپی شد'); }); });
      var again = document.createElement('button');
      again.className = 'btn ghost'; again.type = 'button'; again.innerHTML = ICO.refresh + ' تست دوباره';
      again.addEventListener('click', function () { window.open(data.url, '_blank'); });
      acts.appendChild(open); acts.appendChild(copy); acts.appendChild(again);
      wrap.appendChild(acts);

      // quick login shortcuts: the panel route differs by build (/panel default,
      // /adminas or /alireza for de-branded builds) - show all three, click whichever applies
      var quick = document.createElement('div');
      quick.style.display = 'flex';
      quick.style.flexWrap = 'wrap';
      quick.style.gap = '6px';
      quick.style.marginTop = '8px';
      ['/panel', '/adminas', '/alireza'].forEach(function (route) {
        var a = document.createElement('a');
        a.className = 'btn ghost';
        a.style.fontSize = '12px';
        a.style.padding = '4px 12px';
        a.href = data.url.replace(/\\/+$/, '') + route;
        a.target = '_blank'; a.rel = 'noopener';
        a.textContent = route;
        quick.appendChild(a);
      });
      wrap.appendChild(quick);
    }
    box.appendChild(wrap);
  }

  $('deployBtn').addEventListener('click', function () {
    if (state.busy) return;
    var source = currentSource();
    if (!source) return;
    if (!state.token) return toast('اول توکن API را وارد کن', 'err');
    if (!state.accountId) return toast('حساب کلادفلر را انتخاب کن', 'err');
    var name = $('nameInput').value.trim();
    if (!name) return toast('نام اسکریپت را وارد کن', 'err');

    state.busy = true;
    $('deployBtn').disabled = true;
    $('deployState').textContent = 'در حال استقرار…';
    $('resultBox').hidden = true;
    $('console').innerHTML = '';

    var options = {
      name: name,
      accountId: state.accountId,
      mode: $('modeSelect').value,
      compatibilityDate: $('compatInput').value.trim() || '2024-11-06',
      createD1: $('createD1').checked,
      obfuscate: $('obfuscate') ? $('obfuscate').checked : true,
      createKV: $('createKV').checked,
      kvNamespaceId: $('kvSelect') ? $('kvSelect').value : '',
      kvName: $('kvNameInput') ? $('kvNameInput').value.trim() : '',
      bindings: state.detection ? state.detection.bindings : []
    };
    logLine('step', 'ارسال درخواست استقرار…', 0);
    api('/api/deploy', { source: source, options: options }).then(function (data) {
      (data.steps || []).forEach(function (step, idx) { logLine(step.level || 'step', step.text, 90 * (idx + 1)); });
      setTimeout(function () {
        renderResult(data);
        $('deployState').textContent = data.success ? 'موفق' : 'ناموفق';
        toast(data.message || (data.success ? 'استقرار انجام شد' : 'استقرار ناموفق'), data.success ? '' : 'err');
        if (data.success && data.url) addHistory({ name: data.name || name, mode: data.mode || options.mode, url: data.url, at: Date.now() });
        if (data.pending && data.url) pollHealth(data.url, 0);
      }, 90 * ((data.steps || []).length + 1));
    }).catch(function (err) {
      logLine('err', 'خطا: ' + err.message, 0);
      $('deployState').textContent = 'ناموفق';
      toast('خطای شبکه در استقرار', 'err');
    }).then(function () {
      state.busy = false;
      $('deployBtn').disabled = false;
    });
  });

  // ——— حساب‌ها ———
  function renderAccounts(list) {
    var select = $('account');
    select.innerHTML = '';
    if (!list.length) {
      var opt = document.createElement('option');
      opt.value = ''; opt.textContent = 'حسابی پیدا نشد';
      select.appendChild(opt);
      return;
    }
    list.forEach(function (acc, idx) {
      var o = document.createElement('option');
      o.value = acc.id;
      o.textContent = acc.name;
      select.appendChild(o);
      if (idx === 0) state.accountId = acc.id;
    });
    select.value = state.accountId;
    var chip = $('accountChip');
    chip.innerHTML = ICO.server + ' ' + (list.find(function (a) { return a.id === state.accountId; }) || {}).name;
  }
  function loadAccounts() {
    if (!state.token) return toast('اول توکن را وارد کن', 'err');
    $('loadAccounts').disabled = true;
    api('/api/accounts').then(function (data) {
      if (!data.success) throw new Error(data.message || 'دریافت حساب‌ها ناموفق بود');
      state.accounts = data.accounts || [];
      renderAccounts(state.accounts);
      toast(state.accounts.length ? 'حساب‌ها دریافت شد' : 'هیچ حسابی پیدا نشد', state.accounts.length ? '' : 'err');
    }).catch(function (err) { toast(err.message, 'err'); })
      .then(function () { $('loadAccounts').disabled = false; });
  }
  $('loadAccounts').addEventListener('click', function () { state.token = $('token').value.trim(); saveToken(); loadAccounts(); });
  $('token').addEventListener('change', function () { state.token = $('token').value.trim(); saveToken(); });
  $('account').addEventListener('change', function () {
    state.accountId = $('account').value;
    var chip = $('accountChip');
    var acc = state.accounts.find(function (a) { return a.id === state.accountId; });
    chip.innerHTML = ICO.server + ' ' + (acc ? acc.name : 'حساب انتخاب نشده');
  });
  // ——— KV: نمایش و بارگیری فضاهای موجود ———
  $('createKV').addEventListener('change', function () {
    var on = $('createKV').checked;
    $('kvRow').hidden = !on;
    if (on && $('kvSelect').options.length <= 1 && state.accountId) {
      api('/api/kv-namespaces?account=' + encodeURIComponent(state.accountId)).then(function (data) {
        if (!data.success) return;
        (data.namespaces || []).forEach(function (ns) {
          var o = document.createElement('option');
          o.value = ns.id;
          o.textContent = ns.title || ns.id;
          $('kvSelect').appendChild(o);
        });
      }).catch(function () {});
    }
  });

  $('clearToken').addEventListener('click', function () {
    state.token = ''; state.accounts = []; state.accountId = '';
    $('token').value = ''; saveToken();
    $('account').innerHTML = '<option value="">— ابتدا توکن را وارد کن —</option>';
    $('accountChip').innerHTML = ICO.server + ' حساب انتخاب نشده';
    try { sessionStorage.removeItem('cfd_token'); } catch (e) {}
    toast('توکن از حافظه پاک شد');
  });

  // ——— تاریخچه (localStorage) ———
  // نام history در مرورگر رزرو است (window.history)؛ از readHistory استفاده می‌کنیم
  function readHistory() {
    try { return JSON.parse(localStorage.getItem('cfd_history') || '[]'); } catch (e) { return []; }
  }
  function addHistory(item) {
    var list = readHistory().filter(function (x) { return !(x.name === item.name && x.mode === item.mode); });
    list.unshift(item);
    try { localStorage.setItem('cfd_history', JSON.stringify(list.slice(0, 20))); } catch (e) {}
    renderHistory();
  }
  function renderHistory() {
    var body = $('historyBody');
    var list = readHistory();
    body.innerHTML = '';
    if (!list.length) {
      body.innerHTML = '<tr><td colspan="5" class="empty">هنوز استقراری ثبت نشده</td></tr>';
      return;
    }
    list.forEach(function (item, idx) {
      var tr = document.createElement('tr');
      var td1 = document.createElement('td'); td1.textContent = item.name;
      var td2 = document.createElement('td'); td2.textContent = item.mode === 'pages' ? 'Pages' : 'Workers';
      var td3 = document.createElement('td'); td3.className = 'mono'; td3.textContent = item.url;
      var td4 = document.createElement('td'); td4.textContent = new Date(item.at).toLocaleString('fa-IR');
      var td5 = document.createElement('td');
      var open = document.createElement('a'); open.className = 'btn ghost'; open.href = item.url; open.target = '_blank'; open.rel = 'noopener'; open.innerHTML = ICO.external;
      var del = document.createElement('button'); del.className = 'btn danger'; del.type = 'button'; del.innerHTML = ICO.trash;
      del.addEventListener('click', function () { askDelete(item); });
      td5.appendChild(open); td5.appendChild(del);
      tr.appendChild(td1); tr.appendChild(td2); tr.appendChild(td3); tr.appendChild(td4); tr.appendChild(td5);
      body.appendChild(tr);
    });
  }
  function askDelete(item) {
    state.pendingDelete = item;
    $('confirmText').textContent = 'استقرار «' + item.name + '» از حساب کلادفلر حذف شود؟ این کار برگشت‌پذیر نیست.';
    $('confirmModal').classList.add('is-open');
  }
  $('confirmYes').addEventListener('click', function () {
    var item = state.pendingDelete;
    if (!item) return;
    api('/api/delete', { accountId: state.accountId, name: item.name, mode: item.mode }).then(function (data) {
      if (!data.success) throw new Error(data.message || 'حذف ناموفق بود');
      var list = readHistory().filter(function (x) { return !(x.name === item.name && x.mode === item.mode); });
      try { localStorage.setItem('cfd_history', JSON.stringify(list)); } catch (e) {}
      renderHistory();
      $('confirmModal').classList.remove('is-open');
      toast('حذف شد');
    }).catch(function (err) { toast(err.message, 'err'); });
  });
  $('clearHistory').addEventListener('click', function () {
    try { localStorage.removeItem('cfd_history'); } catch (e) {}
    renderHistory();
    toast('تاریخچه پاک شد');
  });

  // ——— مودال‌ها و راهنما ———
  document.querySelectorAll('[data-close]').forEach(function (b) {
    b.addEventListener('click', function () { $(b.getAttribute('data-close')).classList.remove('is-open'); });
  });
  document.querySelectorAll('.modal').forEach(function (m) {
    m.addEventListener('click', function (e) { if (e.target === m) m.classList.remove('is-open'); });
  });
  function switchHelp(id) {
    document.querySelectorAll('[data-help]').forEach(function (b) { b.classList.toggle('is-active', b.getAttribute('data-help') === id); });
    document.querySelectorAll('[data-help-pane]').forEach(function (p) { p.classList.toggle('is-active', p.getAttribute('data-help-pane') === id); });
    var body = document.querySelector('.help-body');
    if (body) body.scrollTop = 0;
  }
  document.querySelectorAll('[data-help]').forEach(function (b) {
    b.addEventListener('click', function () { switchHelp(b.getAttribute('data-help')); });
  });
  function openHelp() { switchHelp('start'); $('helpModal').classList.add('is-open'); }
  $('helpBtn').addEventListener('click', openHelp);

  document.addEventListener('pointerdown', function (e) {
    var host = e.target.closest('.btn, .icon-btn, .tab, .help-tab');
    if (!host || host.disabled) return;
    var rect = host.getBoundingClientRect();
    var wave = document.createElement('span');
    wave.className = 'ripple';
    wave.style.left = (e.clientX - rect.left) + 'px';
    wave.style.top = (e.clientY - rect.top) + 'px';
    host.appendChild(wave);
    setTimeout(function () { if (wave.parentNode) wave.parentNode.removeChild(wave); }, 620);
  }, { passive: true });

  loadToken();
  renderHistory();
  var noAuto = $('helpNoAuto');
  var skipHelp = false;
  try { skipHelp = localStorage.getItem('cfd_help_off') === '1'; } catch (e) {}
  if (noAuto) {
    noAuto.checked = skipHelp;
    noAuto.addEventListener('change', function () {
      try { localStorage.setItem('cfd_help_off', noAuto.checked ? '1' : '0'); } catch (e) {}
    });
  }
  if (!skipHelp) {
    setTimeout(function () {
      if (document.querySelector('.modal.is-open')) return;
      openHelp();
    }, 2000);
  }
</script>
</body>
</html>`}async function z(a){if(!(a instanceof Uint8Array)||a.length<22)throw new Error("فایل ZIP خالی یا کوچک‌تر از حد انتظار است");let e=new DataView(a.buffer,a.byteOffset,a.byteLength),n=-1,t=Math.max(0,a.length-22-65535);for(let l=a.length-22;l>=t;l--)if(e.getUint32(l,!0)===101010256){n=l;break}if(n<0)throw new Error("فایل ZIP معتبر نیست (امضای پایان پیدا نشد)");let r=e.getUint16(n+10,!0);if(r>1500)throw new Error("تعداد فایل‌های ZIP بیشتر از سقف مجاز است");let o=e.getUint32(n+16,!0),s=[],i=0,d=new TextDecoder;for(let l=0;l<r&&!(o+46>a.length||e.getUint32(o,!0)!==33639248);l++){let p=e.getUint16(o+10,!0),b=e.getUint32(o+20,!0),m=e.getUint16(o+28,!0),g=e.getUint16(o+30,!0),k=e.getUint16(o+32,!0),v=e.getUint32(o+42,!0),x=d.decode(a.subarray(o+46,o+46+m));if(o+=46+m+g+k,!x||x.endsWith("/")||x.includes("..")||x.startsWith("/")||x.includes("\\")||x.length>240||v+30>a.length)continue;let C=e.getUint16(v+26,!0),B=e.getUint16(v+28,!0),c=v+30+C+B;if(c+b>a.length)continue;let u=a.subarray(c,c+b),$;if(p===0)$=u;else if(p===8)$=await Ae(u);else throw new Error("روش فشرده‌سازی ZIP پشتیبانی نمی‌شود: "+p);if($.length>8388608)throw new Error("یکی از فایل‌های ZIP بیش از ۸ مگابایت است");if(i+=$.length,i>41943040)throw new Error("حجم بازشدهٔ ZIP بیشتر از ۴۰ مگابایت است");s.push({path:x,data:$})}if(!s.length)throw new Error("هیچ فایلی داخل ZIP پیدا نشد");return s}async function Ae(a){if(typeof DecompressionStream!="function")throw new Error("محیط اجرا از DecompressionStream پشتیبانی نمی‌کند");let e=new Blob([a]).stream().pipeThrough(new DecompressionStream("deflate-raw"));return new Uint8Array(await new Response(e).arrayBuffer())}function j(a){if(!a.length||a.filter(t=>t.path.includes("/")).length<a.length*.8)return a;let n=a[0].path.split("/")[0];return a.every(t=>t.path.startsWith(n+"/"))?a.map(t=>({...t,path:t.path.slice(n.length+1)})):a}var _e=["node_modules/",".git/",".github/",".wrangler/","dist/assets/","scripts/"];function Ie(a=""){let e={main:"",name:"",compatibilityDate:"",bindings:[],d1:[],kv:[],r2:[],vars:[],crons:[]},n=String(a).split(/\r?\n/),t="";for(let r of n){let o=r.trim();if(!o||o.startsWith("#"))continue;let s=o.match(/^\[\[?([^\]]+)\]\]?$/);if(s){t=s[1].trim();continue}if(t==="triggers"){let p=o.match(/^crons\s*=\s*\[(.*)\]\s*(#.*)?$/);if(p)for(let b of p[1].matchAll(/"([^"]+)"/g))e.crons.push(b[1]);continue}let i=o.match(/^([A-Za-z0-9_.-]+)\s*=\s*"([^"]*)"/);if(!i)continue;let[,d,l]=i;if(!t){d==="main"?e.main=l:d==="name"?e.name=l:d==="compatibility_date"&&(e.compatibilityDate=l);continue}t==="d1_databases"&&d==="binding"&&e.d1.push({name:l,id:""}),t==="d1_databases"&&d==="database_id"&&e.d1.length&&(e.d1[e.d1.length-1].id=l),t==="kv_namespaces"&&d==="binding"&&e.kv.push({name:l,id:""}),t==="kv_namespaces"&&d==="id"&&e.kv.length&&(e.kv[e.kv.length-1].id=l),t==="r2_buckets"&&d==="binding"&&e.r2.push({name:l,bucket:""}),t==="r2_buckets"&&d==="bucket_name"&&e.r2.length&&(e.r2[e.r2.length-1].bucket=l),t==="vars"&&e.vars.push({name:d,text:l})}return e}function Be(a){return a.filter(e=>e&&e.path&&!_e.some(n=>e.path.startsWith(n))).filter(e=>!e.path.split("/").includes("..")).filter(e=>e.data.length<=10485760)}function De(a){return/export\s+default\s*(\{|[A-Za-z_$])/.test(a)&&/fetch\s*\(/.test(a)}function G(a){return/addEventListener\(\s*['"]fetch['"]/.test(a)}function X(a,e={}){let n=Be(a||[]),t=[];if(!n.length)throw new Error("هیچ فایل قابل استقراری در منبع پیدا نشد");let r=n.filter(c=>/\.(m?js|cjs)$/i.test(c.path)),o=n.find(c=>/^wrangler\.(toml|jsonc?)$/i.test(c.path)),s=n.find(c=>c.path==="package.json"),i=n.find(c=>c.path==="_worker.js"||c.path==="functions/_worker.js"),d=n.some(c=>c.path==="index.html"),l=n.some(c=>c.path.startsWith("dist/")&&c.path.endsWith(".html")),p="worker",b="",m="worker-module",g=e.name||"",k="",v=[],x=[],C=[];if(o){let c=Ie(new TextDecoder().decode(o.data));g=g||c.name||"",k=c.compatibilityDate||"",c.main&&n.some(u=>u.path===c.main)&&(b=c.main),v=[...c.d1.map(u=>({type:"d1",name:u.name,id:u.id})),...c.kv.map(u=>({type:"kv_namespace",name:u.name,namespace_id:u.id})),...c.r2.map(u=>({type:"r2_bucket",name:u.name,bucket_name:u.bucket})),...c.vars.map(u=>({type:"plain_text",name:u.name,text:u.text}))],x=c.crons;for(let u of v)u.type!=="plain_text"&&(u.type==="r2_bucket"?!u.bucket_name:!(u.id||u.namespace_id))&&t.push("binding «"+u.name+"» در wrangler.toml شناسه ندارد و باید در تنظیمات پر شود")}if(i&&!b)p="worker",m="worker-module",b=i.path,C=n.filter(c=>c!==i);else if(i&&b===i.path)p="worker",m="worker-module",C=n.filter(c=>c!==i);else if(!b&&l)p="pages",m="pages-static",C=n.filter(c=>c.path.startsWith("dist/")).map(c=>({...c,path:c.path.slice(5)})),b="";else if(!b&&d)p="pages",m="pages-static",C=n.filter(c=>!c.path.startsWith("node_modules/")),b="";else if(!b){let c=r.map(u=>({file:u,src:new TextDecoder().decode(u.data.subarray(0,4e3))})).filter(u=>De(u.src)||G(u.src)).sort((u,$)=>$.file.data.length-u.file.data.length);if(c.length)b=c[0].file.path,m=G(c[0].src)?"worker-classic":"worker-module",c.length>1&&t.push("چند فایل شبیه ورکر پیدا شد؛ «"+b+"» انتخاب شد. اگر اشتباه است در تنظیمات عوضش کن.");else if(r.length)b=r.sort((u,$)=>$.data.length-u.data.length)[0].path,m="worker-module",t.push("هیچ فایل ورکر مشخصی پیدا نشد؛ بزرگ‌ترین فایل JS به‌عنوان ورودی انتخاب شد");else throw new Error("فایل ورکر یا index.html پیدا نشد")}if(s)try{let c=JSON.parse(new TextDecoder().decode(s.data));g=e.name||g||c.name||"",!k&&c.cloudflare&&c.cloudflare.compatibility_date&&(k=c.cloudflare.compatibility_date)}catch{}g=String(e.name||g||"my-panel").toLowerCase().replace(/[^a-z0-9-]+/g,"-").replace(/^-+|-+$/g,"").slice(0,54)||"my-panel";let B=n.reduce((c,u)=>c+u.data.length,0);return B>10*1024*1024&&t.push("حجم پروژه بیشتر از ۱۰ مگابایت است؛ ممکن است آپلود رد شود"),p==="pages"&&m==="pages-static"&&t.push("پروژهٔ استاتیک است: فایل‌ها مستقیم روی Pages آپلود می‌شوند (بدون build)"),m==="worker-classic"&&t.push("ورکر کلاسیک (addEventListener) شناسایی شد؛ بدون main_module استقرار داده می‌شود"),{mode:p,kind:m,name:g,mainFile:b,compatibilityDate:k||"2024-11-06",bindings:v,crons:x,warnings:t,sizeBytes:B,fileCount:n.length,files:p==="pages"?C:n}}var Le=/\.(m?js)$/i,Me=new TextDecoder,Q=new TextEncoder,ee=a=>Array.from(a,e=>e.toString(16).padStart(2,"0")).join("");function te(){let a=new Uint8Array(16);return crypto.getRandomValues(a),ee(a)}async function O(a){let e=[...a].sort((i,d)=>i.path<d.path?-1:i.path>d.path?1:0),n=[];for(let i of e)n.push(Q.encode(i.path.length+":"+i.path+":")),n.push(i.data);let t=n.reduce((i,d)=>i+d.length,0),r=new Uint8Array(t),o=0;for(let i of n)r.set(i,o),o+=i.length;let s=await crypto.subtle.digest("SHA-256",r);return ee(new Uint8Array(s))}function ze(a,e){let n=s=>"0x"+a.slice(s,s+8),t="__cfd$"+a.slice(0,8)+"$"+e,r="__cfd$"+a.slice(8,16)+"$"+e;return[`;var ${t}=${n(0)};void ${t};`,`var ${r}=[${t}].map(function(v){return v^${n(8)};});void ${r};`].join(`
`)}function ae(a,e,n){let r=`/*! build ${e.slice(0,10)} · ${n||"alireza-tune"} · unique-per-deploy */
`;return a.map((o,s)=>{if(!Le.test(o.path))return o;let i=Me.decode(o.data),d=r+i+`
`+ze(e,s+1)+`
`;return{...o,data:Q.encode(d)}})}var je="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456780-_",Pe="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!@$&*_-+;:,.";function ne(a,e,n){let t=e+Math.floor(Math.random()*(n-e+1)),r=new Uint8Array(t);crypto.getRandomValues(r);let o="";for(let s=0;s<t;s++)o+=a[r[s]%a.length];return o}function Ne(a){let e=Object.keys(a);for(let t=e.length-1;t>0;t--){let r=Math.floor(Math.random()*(t+1));[e[t],e[r]]=[e[r],e[t]]}let n={};for(let t of e)n[t]=a[t];return n}function re(a){return a.startsWith("Object.assign(globalThis")||a.includes("EMBEDED_SETTINGS")}function oe({accountId:a,token:e,mainDomain:n,email:t,securePath:r}){return Ne({accID:a,accEmail:t||"",apiToken:e,vlUUID:crypto.randomUUID(),trPass:ne(Pe,16,20),securePath:r||ne(je,12,16),proxyIpMode:"proxyip",proxyIPs:[],prefixes:[],fallback:"",dohUrl:"",mainDomain:n})}function ie(a,e){return`const EMBEDED_SETTINGS = ${JSON.stringify(e)};${a}`}var He="https://api.cloudflare.com/client/v4",f=class extends Error{constructor(e,{status:n=0,code:t=0,errors:r=[]}={}){super(e),this.status=n,this.code=t,this.errors=r}},se={1e4:"توکن API نامعتبر است یا منقضی شده",10001:"درخواست نامعتبر است",10007:"توکن به این حساب دسترسی ندارد",10013:"سهمیهٔ حساب تمام شده است",10021:"آپلود رد شد؛ متن خطای کلادفلر را ببین (کد ۱۰۰۲۱)",8000009:"پروژه از قبل وجود دارد",1101:"استقرار ناسالم شد (1101)؛ حذف و آپلود مجدد لازم است",10063:"توکن اجازهٔ Workers Scripts را ندارد",10064:"توکن اجازهٔ Pages را ندارد"};function Ue(a,e){let n=Array.isArray(e?.errors)?e.errors:[],t=n[0]||{},r=Number(t.code||0),o=se[r]||t.message||e?.message||"خطای نامشخص از کلادفلر",s=t.message&&se[r]?" ("+t.message+")":"";return new f(o+s,{status:a,code:r,errors:n})}async function E(a,e,{method:n="GET",body:t,headers:r={}}={}){if(!a)throw new f("توکن API کلادفلر را وارد کن",{status:401});let o=t instanceof Uint8Array||t instanceof ArrayBuffer||t instanceof Blob,s=t instanceof FormData||o,i={method:n,headers:{Authorization:"Bearer "+a,...t&&!s?{"Content-Type":"application/json"}:{},...r}};t&&(i.body=s||typeof t=="string"?t:JSON.stringify(t));let d=await fetch(He+e,i),l=null,p=await d.text();if(p)try{l=JSON.parse(p)}catch{l={raw:p}}if(!d.ok||l?.success===!1)throw Ue(d.status,l);return l}async function le(a){return((await E(a,"/accounts?per_page=50")).result||[]).map(n=>({id:n.id,name:n.name}))}function de(a){let e="----cfdeployer"+(crypto.randomUUID?crypto.randomUUID().replace(/-/g,""):Date.now()),n=new TextEncoder,t=[];for(let i of a){t.push(n.encode("--"+e+`\r
`));let d='Content-Disposition: form-data; name="'+i.name+'"';i.filename&&(d+='; filename="'+i.filename+'"'),t.push(n.encode(d+`\r
`)),i.contentType&&t.push(n.encode("Content-Type: "+i.contentType+`\r
`)),t.push(n.encode(`\r
`)),t.push(typeof i.data=="string"?n.encode(i.data):i.data),t.push(n.encode(`\r
`))}t.push(n.encode("--"+e+`--\r
`));let r=t.reduce((i,d)=>i+d.length,0),o=new Uint8Array(r),s=0;for(let i of t)o.set(i,s),s+=i.length;return{body:o,contentType:"multipart/form-data; boundary="+e}}var P=a=>String(a).split("/").pop();async function pe(a,e,n){try{return await E(a,`/accounts/${e}/workers/scripts/${encodeURIComponent(n)}`),!0}catch(t){if(t.status===404)return!1;throw t}}async function N(a,e,n){try{return await E(a,`/accounts/${e}/workers/scripts/${encodeURIComponent(n)}`,{method:"DELETE"}),!0}catch(t){if(t.status===404)return!1;throw t}}async function R({token:a,accountId:e,name:n,files:t,mainFile:r,bindings:o,compatibilityDate:s,classic:i}){let d=new Map,l=t.find(c=>c.path===r)||t.find(c=>P(c.path)===P(r||""))||t[0],p=l?new TextDecoder().decode(l.data.subarray(0,8192)):"",b=!(/from\s+['\"]\.\.\//m.test(p)||/from\s+['\"]\.\//m.test(p)),m=l?l.path.split("/").slice(0,-1).join("/"):"",g=c=>m&&c.startsWith(m+"/")?c.slice(m.length+1):c,k;if(l&&b)k=P(l.path),d.set(k,l);else{for(let c of t){if(!/\.(m?js|cjs)$/i.test(c.path)||m&&!c.path.startsWith(m+"/"))continue;let u=g(c.path);d.has(u)||d.set(u,c)}k=l?g(l.path):P(r||t[0].path)}if(i&&(k=""),!i&&!d.has(k))throw new f("فایل ورودی «"+k+"» بین ماژول‌ها پیدا نشد");let v={compatibility_date:s||"2024-11-06",bindings:(o||[]).filter(c=>c&&c.name&&(c.type==="plain_text"||c.id||c.namespace_id||c.bucket_name))};i||(v.main_module=k);let x=[{name:"metadata",data:JSON.stringify(v),contentType:"application/json"}];for(let[c,u]of d)x.push({name:c,filename:c,contentType:i?"application/javascript":"application/javascript+module",data:u.data});let{body:C,contentType:B}=de(x);return await E(a,`/accounts/${e}/workers/scripts/${encodeURIComponent(n)}`,{method:"PUT",body:C,headers:{"Content-Type":B}}),{mainModule:i?null:k,moduleCount:d.size}}async function F(a,e,n,t=[]){let r=(Array.isArray(t)?t:[]).map(o=>String(o||"").trim()).filter(Boolean).slice(0,5);return r.length?(await E(a,`/accounts/${e}/workers/scripts/${encodeURIComponent(n)}/schedules`,{method:"PUT",body:r.map(o=>({cron:o}))}),r.length):0}async function V(a,e,n){await E(a,`/accounts/${e}/workers/scripts/${encodeURIComponent(n)}/subdomain`,{method:"POST",body:{enabled:!0,previews_enabled:!1}})}async function W(a,e){try{return(await E(a,`/accounts/${e}/workers/subdomain`))?.result?.subdomain||""}catch{return""}}async function ue(a,e){return((await E(a,`/accounts/${e}/storage/kv/namespaces?per_page=100`)).result||[]).map(t=>({id:t.id,title:t.title}))}async function he(a,e,n){return(await E(a,`/accounts/${e}/storage/kv/namespaces`,{method:"POST",body:{title:n}})).result}async function fe(a,e,n){return(await E(a,`/accounts/${e}/d1/database`,{method:"POST",body:{name:n}})).result}async function me(a,e,n,t){let r=String(t||"").split(";").map(s=>s.trim()).filter(Boolean),o=[];for(let s of r){let i=await E(a,`/accounts/${e}/d1/database/${n}/query`,{method:"POST",body:{sql:s}});o.push(i.result)}return o.length}async function ge(a,e,n){try{return{created:!1,project:(await E(a,`/accounts/${e}/pages/projects/${encodeURIComponent(n)}`)).result}}catch(t){if(t.status!==404&&t.code!==8000009)throw t}try{return{created:!0,project:(await E(a,`/accounts/${e}/pages/projects`,{method:"POST",body:{name:n,production_branch:"main"}})).result}}catch(t){if(t.code===8000009)return{created:!1,project:null};throw t}}async function ce(a){let e=await crypto.subtle.digest("SHA-256",a),n="",t=new Uint8Array(e);for(let r=0;r<t.length;r++)n+=String.fromCharCode(t[r]);return btoa(n)}var Oe={html:"text/html; charset=utf-8",js:"application/javascript; charset=utf-8",mjs:"application/javascript; charset=utf-8",css:"text/css; charset=utf-8",json:"application/json; charset=utf-8",svg:"image/svg+xml",txt:"text/plain; charset=utf-8",ico:"image/x-icon",png:"image/png",webmanifest:"application/manifest+json"};async function be({token:a,accountId:e,name:n,files:t}){let r={},o=[];for(let p of t){if(/^_worker\.js$/i.test(p.path))continue;let b="/"+p.path.replace(/^\/+/,""),m=await ce(p.data);r[b]=m;let g=(p.path.split(".").pop()||"").toLowerCase();o.push({name:m,filename:m,contentType:Oe[g]||"application/octet-stream",data:p.data})}let s=t.find(p=>/^_worker\.js$/i.test(p.path));if(s){let p=await ce(s.data);r["/_worker.js"]=p,o.push({name:p,filename:p,contentType:"application/javascript",data:s.data})}if(!o.length)throw new f("هیچ فایلی برای آپلود روی Pages وجود ندارد");let{body:i,contentType:d}=de([{name:"manifest",data:JSON.stringify(r),contentType:"application/json"},...o]);return{url:(await E(a,`/accounts/${e}/pages/projects/${encodeURIComponent(n)}/deployments`,{method:"POST",body:i,headers:{"Content-Type":d}}))?.result?.url||"",uploads:o.length}}async function D(a,{retries:e=3,delayMs:n=5e3,sleep:t=H}={}){let r=[];for(let s=0;s<e;s++){s>0&&await t(n);try{let i=await fetch(a,{redirect:"follow",headers:{"User-Agent":"alireza-tune-deployer/1.0"}}),d=(await i.text()).slice(0,4e3),l=/error\s*(code)?\s*[:#]?\s*1101/i.test(d)||/worker threw (a )?(runtime )?exception/i.test(d);if(r.push({status:i.status,bad1101:l}),i.status!==404&&i.status<500&&!l)return{ok:!0,status:i.status,attempts:r};if(l)return{ok:!1,status:1101,reason:"1101",attempts:r}}catch(i){r.push({status:0,error:String(i?.message||i)})}}let o=r[r.length-1]||{};return{ok:!1,status:o.status||0,reason:o.bad1101?"1101":"unreachable",attempts:r}}function H(a){return new Promise(e=>setTimeout(e,a))}function ve(a=[]){return a.map(e=>!e||!e.name?null:e.type==="d1"?{type:"d1",name:e.name,id:e.id}:e.type==="kv_namespace"?{type:"kv_namespace",name:e.name,namespace_id:e.namespace_id||e.id}:e.type==="r2_bucket"?{type:"r2_bucket",name:e.name,bucket_name:e.bucket_name||e.id}:e.type==="plain_text"?{type:"plain_text",name:e.name,text:String(e.text??"")}:null).filter(Boolean)}var M=12*1024*1024,ye={"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"content-type, x-cf-token, x-cf-account","Access-Control-Allow-Methods":"GET, POST, OPTIONS"},xe={"Cache-Control":"no-store, max-age=0","X-Content-Type-Options":"nosniff","Referrer-Policy":"no-referrer","X-Frame-Options":"DENY","Permissions-Policy":"camera=(), microphone=(), geolocation=(), payment=()","Cross-Origin-Opener-Policy":"same-origin","Content-Security-Policy":"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"},A=(a,e=200)=>new Response(JSON.stringify(a),{status:e,headers:{"Content-Type":"application/json; charset=utf-8",...xe,...ye}}),w=(a,e=400,n={})=>A({success:!1,message:a,...n},e),Re=/^[a-f0-9]{32}$/i,Fe=/^[A-Za-z0-9_\-]{20,200}$/,we=/^[a-z0-9][a-z0-9-]{0,53}$/,Ve=/^\d{4}-\d{2}-\d{2}$/,We=a=>Re.test(String(a||"").trim()),U=a=>{let e=String(a.headers.get("x-cf-token")||"").trim();if(e&&!Fe.test(e))throw new f("توکن API معتبر نیست",{status:401});return e},q=a=>{let e=String(a||"").trim();if(e&&!We(e))throw new f("شناسهٔ حساب کلادفلر معتبر نیست",{status:400});return e},qe=150,ke=600*1e3,L=new Map;function Ke(a){let e=Date.now(),n=L.get(a)||{count:0,reset:e+ke};if(e>n.reset&&(n.count=0,n.reset=e+ke),n.count+=1,L.set(a,n),L.size>4e3)for(let[t,r]of L)r.reset<e&&L.delete(t);return n.count<=qe}var Ye=/(^|\.)(localhost|local|internal|home\.arpa|metadata|metadata\.google\.internal)$/i,Ze=/^\d{1,3}(\.\d{1,3}){3}$/;function Je(a){let e;try{e=new URL(String(a||""))}catch{throw new f("آدرس معتبر نیست")}if(e.protocol!=="http:"&&e.protocol!=="https:")throw new f("فقط آدرس‌های http و https مجاز هستند");if(e.username||e.password)throw new f("آدرس نباید نام کاربری/رمز داشته باشد");if(e.port&&e.port!=="80"&&e.port!=="443")throw new f("پورت آدرس مجاز نیست");let n=e.hostname.toLowerCase().replace(/^\[|\]$/g,"");if(Ye.test(n))throw new f("آدرس‌های داخلی/خصوصی مجاز نیستند");if(n==="::1"||n==="0.0.0.0"||n.startsWith("fc")||n.startsWith("fd")||n.startsWith("fe80"))throw new f("آدرس‌های داخلی/خصوصی مجاز نیستند");if(Ze.test(n))throw new f("استفاده از آدرس IP مجاز نیست؛ دامنه بده");return e}async function K(a,e={},n=0){let t=Je(a),r=await fetch(t.toString(),{...e,redirect:"manual"});if(r.status>=300&&r.status<400){if(n>=3)throw new f("تعداد ریدایرکت‌ها زیاد است");let o=r.headers.get("location");if(!o)throw new f("ریدایرکت نامعتبر است");return K(new URL(o,t).toString(),e,n+1)}return r}function Ge(a){let e=String(a||"").replace(/^data:[^;]+;base64,/,"").replace(/\s+/g,""),n=atob(e),t=new Uint8Array(n.length);for(let r=0;r<n.length;r++)t[r]=n.charCodeAt(r);return t}async function Xe(a={}){let e=String(a.type||"").toLowerCase();if(e==="text"){let n=String(a.content||"");if(!n.trim())throw new f("محتوای فایل خالی است");return{files:[{path:String(a.name||"worker.js").replace(/[^\w.\-]/g,"")||"worker.js",data:new TextEncoder().encode(n)}],origin:"فایل آپلودی"}}if(e==="zip"){if(typeof a.base64!="string"||!a.base64)throw new f("دادهٔ زیپ ارسال نشده است");if(a.base64.length>M*1.4)throw new f("حجم زیپ بیشتر از سقف مجاز است",{status:413});let n=Ge(a.base64);if(n.length>M)throw new f("حجم زیپ بیشتر از سقف مجاز است",{status:413});return{files:j(await z(n)),origin:"زیپ آپلودی"}}if(e==="url"){let n=String(a.url||"").trim();if(!/^https?:\/\//i.test(n))throw new f("آدرس باید با http یا https شروع شود");let t=await K(n,{headers:{"User-Agent":"alireza-tune-deployer/1.0",Accept:"*/*"}});if(!t.ok)throw new f("دانلود منبع ناموفق بود (HTTP "+t.status+")");let r=new Uint8Array(await t.arrayBuffer());if(r.length>M)throw new f("حجم منبع بیشتر از سقف مجاز است",{status:413});return/\.zip(\?|$)/i.test(n)||(t.headers.get("content-type")||"").includes("zip")||r[0]===80&&r[1]===75?{files:j(await z(r)),origin:"آدرس آنلاین (زیپ)"}:{files:[{path:n.split("?")[0].split("/").pop()||"worker.js",data:r}],origin:"آدرس آنلاین (فایل)"}}if(e==="github"){let n=String(a.repo||"").trim(),t=n.match(/github\.com\/([^/]+)\/([^/#?]+)/i)||n.match(/^([\w.-]+)\/([\w.-]+)$/);if(!t)throw new f("آدرس مخزن گیت‌هاب معتبر نیست");let r=t[1],o=t[2].replace(/\.git$/,""),s=String(a.branch||"").trim()||"HEAD",i={Accept:"application/vnd.github+json","User-Agent":"alireza-tune-deployer/1.0"};a.token&&(i.Authorization="Bearer "+String(a.token).replace(/[^\w.\-]/g,""));for(let p of[r,o])if(!/^[\w.-]{1,100}$/.test(p))throw new f("نام مالک یا مخزن معتبر نیست");let d=await K("https://api.github.com/repos/"+r+"/"+o+"/zipball/"+encodeURIComponent(s),{headers:i});if(!d.ok)throw new f(d.status===404?"مخزن یا برنچ پیدا نشد (برای ریپوی خصوصی توکن گیت‌هاب لازم است)":"دریافت زیپ از گیت‌هاب ناموفق بود (HTTP "+d.status+")");let l=new Uint8Array(await d.arrayBuffer());if(l.length>M)throw new f("حجم مخزن بیشتر از سقف مجاز است",{status:413});return{files:j(await z(l)),origin:"مخزن گیت‌هاب"}}throw new f("نوع منبع پشتیبانی نمی‌شود")}async function Ce(a,e={}){let n=await Xe(a),t=X(n.files,e);return{resolved:n,detection:t}}function $e(a){let e=["schema.sql","db/schema.sql","sql/schema.sql","migrations/schema.sql"];for(let n of e){let t=a.find(r=>r.path===n);if(t)return new TextDecoder().decode(t.data)}return""}async function Qe({token:a,accountId:e,name:n,files:t,mainFile:r,classic:o,bindings:s,compatibilityDate:i,crons:d=[],log:l,sleep:p}){let b=await pe(a,e,n);l("step",b?"آماده‌سازی نسخهٔ «"+n+"»…":"استقرار نسخهٔ جدید «"+n+"»…"),b&&await N(a,e,n);let m=await R({token:a,accountId:e,name:n,files:t,mainFile:r,bindings:s,compatibilityDate:i,classic:o});if(l("ok","آپلود نسخه انجام شد ("+m.moduleCount+" ماژول"+(m.mainModule?", ورودی: "+m.mainModule:"")+")"),await V(a,e,n),l("ok","آدرس workers.dev فعال شد"),d.length)try{let C=await F(a,e,n,d);l("ok","کرون‌تریگر ثبت شد ("+C+" زمان‌بندی: "+d.slice(0,5).join(" | ")+")")}catch(C){l("warn","ثبت کرون ناموفق بود؛ بعداً از Settings → Triggers اضافه کن ("+(C?.message||"خطا")+")")}let g="";try{g=await W(a,e)}catch{g=""}let k="https://"+n+(g?"."+g:"")+".workers.dev";l("step","انتظار برای انتشار و تست سلامت…");let v=await D(k,{retries:4,delayMs:5e3,sleep:p});if(!v.ok&&v.reason==="1101"){if(l("warn","پاسخ ۱۱۰۱ دیده شد؛ یک تلاش دوبارهٔ خودکار انجام می‌شود"),await N(a,e,n),await R({token:a,accountId:e,name:n,files:t,mainFile:r,bindings:s,compatibilityDate:i,classic:o}),await V(a,e,n),d.length)try{await F(a,e,n,d)}catch{}l("step","تلاش دوم؛ تست سلامت دوباره…"),v=await D(k,{retries:4,delayMs:5e3,sleep:p})}v.ok?l("ok","سلامت تأیید شد (HTTP "+v.status+")"):v.status===404?l("warn","آدرس در حال انتشار است؛ چند ثانیه دیگر آماده می‌شود"):l("err",v.reason==="1101"?"همچنان ۱۱۰۱ برمی‌گردد؛ تنظیمات binding و فایل ورودی را بررسی کن":"آدرس هنوز پاسخ سالم نداد");let x=!v.ok&&v.status===404;return{url:k,health:v,pending:x}}async function et({token:a,accountId:e,name:n,files:t,log:r,sleep:o}){let{created:s}=await ge(a,e,n);r("ok",s?"پروژهٔ Pages ساخته شد":"پروژهٔ Pages از قبل وجود داشت");let i=await be({token:a,accountId:e,name:n,files:t});r("ok","آپلود استقرار انجام شد ("+i.uploads+" فایل)");let d=i.url||"https://"+n+".pages.dev";r("step","انتظار برای انتشار و تست سلامت…");let l=await D(d,{retries:3,delayMs:5e3,sleep:o});return l.ok?r("ok","سلامت تأیید شد (HTTP "+l.status+")"):r("warn","آدرس Pages ممکن است چند دقیقه بعد آماده شود"),{url:d,health:l,pending:!l.ok&&l.status===404}}async function tt(a,e){let n=U(a),t=e.options||{},r=[],o=(s,i)=>r.push({level:s,text:i,at:Date.now()});try{o("step","خواندن منبع پروژه…");let{resolved:s,detection:i}=await Ce(e.source,{name:t.name});if(o("ok","منبع خوانده شد: "+s.origin+" ("+i.fileCount+" فایل، "+Math.round(i.sizeBytes/1024)+" KB)"),o("ok","تشخیص: "+i.kind+" — ورودی: "+(i.mainFile||"استاتیک")),!n)throw new f("توکن API کلادفلر را وارد کن",{status:401});let d=q(t.accountId||a.headers.get("x-cf-account"));if(!d)throw new f("حساب کلادفلر انتخاب نشده است");let l=String(t.name||i.name).toLowerCase().replace(/[^a-z0-9-]+/g,"-").slice(0,54).replace(/-+$/,"")||"my-panel";if(!we.test(l))throw new f("نام استقرار باید با حرف یا رقم شروع شود و فقط a-z، 0-9 و - داشته باشد");let p=t.mode==="pages"?"pages":"worker";i.mode==="pages"&&t.mode===void 0&&(p="pages");let b=i.kind==="worker-classic",m=String(t.compatibilityDate||i.compatibilityDate||"2024-11-06");if(!Ve.test(m))throw new f("compatibility_date باید به شکل YYYY-MM-DD باشد");let g=ve(Array.isArray(t.bindings)?t.bindings:i.bindings),k=s.files.find(y=>y.path===i.mainFile),v=!!k&&re(new TextDecoder().decode(k.data));v&&o("ok","پنل BPB / Alireza شناسایی شد؛ تنظیمات و D1 به‌صورت خودکار ساخته می‌شود");let x=$e(s.files),C=g.find(y=>y.type==="d1"&&!y.id);if(p==="worker"&&(t.createD1||C||v&&!g.find(y=>y.type==="d1"))){let y=String(t.d1Name||l+"-db").replace(/[^a-z0-9-]+/g,"-");o("step","ساخت دیتابیس D1 با نام «"+y+"»…");let S=await fe(n,d,y),_=S?.uuid||S?.id;if(!_)throw new f("ساخت دیتابیس D1 ناموفق بود");o("ok","دیتابیس ساخته شد: "+_);let T=g.find(I=>I.type==="d1");if(T?T.id=_:g.push({type:"d1",name:"DB",id:_}),x){let I=await me(n,d,_,x);o("ok","schema.sql اجرا شد ("+I+" دستور)")}}else if(p==="worker"){let y=g.find(S=>S.type==="d1"&&!S.id);y&&o("warn","binding «"+y.name+"» شناسهٔ D1 ندارد؛ ممکن است خطای ۱۱۰۱ بگیری")}if(p==="worker"&&t.createKV){let y=String(t.kvName||l+"-kv").replace(/[^a-z0-9-_]+/g,"-"),S=String(t.kvNamespaceId||"").trim();o("step",S?"استفاده از فضای KV موجود…":"ساخت فضای KV با نام «"+y+"»…");let T=(S?{id:S}:await he(n,d,y))?.id;if(!T)throw new f("ساخت فضای KV ناموفق بود");o("ok","فضای KV آماده است: "+T);let I=g.find(Z=>Z.type==="kv_namespace");I?I.namespace_id=T:g.push({type:"kv_namespace",name:"KV",namespace_id:T})}else if(p==="worker"){let y=g.find(S=>S.type==="kv_namespace"&&!S.namespace_id);y&&o("warn","binding «"+y.name+"» شناسهٔ KV ندارد؛ ممکن است خطای ۱۱۰۱ بگیری")}if(v&&p==="worker"&&k){let y="";try{y=await W(n,d)}catch{}let S=l+(y?"."+y:"")+".workers.dev",_=oe({accountId:d,token:n,mainDomain:S}),T=ie(new TextDecoder().decode(k.data),_),I=s.files.indexOf(k);s.files[I]={...k,data:new TextEncoder().encode(T)},o("ok","تنظیمات پنل جاسازی شد (مسیر امن، UUID، رمز ترابوجاد تازه)")}let c=s.files,u="";if(t.obfuscate!==!1){let y=te();c=ae(s.files,y,l),u=(await O(c)).slice(0,20),o("ok","مبهم‌سازی منحصربه‌فرد اعمال شد · اثر انگشت "+u)}else u=(await O(s.files)).slice(0,20);o("step","شروع استقرار روی "+(p==="pages"?"Pages":"Workers")+" با نام «"+l+"»…");let $=p==="pages"?await et({token:n,accountId:d,name:l,files:c,log:o,sleep:t._sleep||H}):await Qe({token:n,accountId:d,name:l,files:c,mainFile:i.mainFile,classic:b,bindings:g,compatibilityDate:m,crons:Array.isArray(t.crons)?t.crons:i.crons||[],log:o,sleep:t._sleep||H}),Y=!!$.health?.ok,Ee=Y||!!$.pending;return A({success:Ee,pending:!!$.pending,message:Y?"استقرار با موفقیت انجام شد و پنل پاسخ می‌دهد":$.pending?"استقرار انجام شد؛ آدرس در حال انتشار است و تا چند ثانیه باز می‌شود":"استقرار انجام شد ولی آدرس هنوز پاسخ سالم نداد",url:$.url,health:$.health,mode:p,name:l,bpb:v,fingerprint:u,detection:{kind:i.kind,mainFile:i.mainFile,warnings:i.warnings,fileCount:i.fileCount,sizeBytes:i.sizeBytes},steps:r})}catch(s){let i=s instanceof f?s.message:String(s?.message||s);return o("err",i),A({success:!1,message:i,steps:r},s instanceof f&&s.status?s.status:400)}}var ft={async fetch(a){let e=new URL(a.url),n=e.pathname.replace(/\/+$/,"")||"/";if(a.method==="OPTIONS")return new Response(null,{status:204,headers:ye});if(a.method==="GET"&&(n==="/"||n==="/index.html"))return new Response(J({origin:e.origin}),{headers:{"Content-Type":"text/html; charset=utf-8",...xe}});if(a.method==="POST"){let t=a.headers.get("origin");if(t&&t!==e.origin)return w("منبع درخواست مجاز نیست",403);let r=a.headers.get("cf-connecting-ip")||"unknown";if(!Ke(r))return w("تعداد درخواست‌ها زیاد است؛ چند دقیقه بعد تلاش کن",429)}if(a.method==="GET"&&n==="/health")return A({success:!0,ok:!0,name:"alireza-tune-deployer",time:new Date().toISOString()});if(a.method==="GET"&&n==="/api/accounts")try{let t=U(a);if(!t)return w("توکن API کلادفلر را وارد کن",401);let r=await le(t);return A({success:!0,accounts:r})}catch(t){return w(t?.message||"دریافت حساب‌ها ناموفق بود",t?.status||400)}if(a.method==="POST"&&(n==="/api/inspect"||n==="/api/deploy")){if(Number(a.headers.get("content-length")||0)>M)return w("حجم درخواست بیشتر از ۱۲ مگابایت است",413);let r;try{r=await a.json()}catch{return w("بدنهٔ درخواست JSON معتبر نیست",400)}if(!r||!r.source)return w("منبع پروژه (source) ارسال نشده است",400);if(n==="/api/inspect")try{let{resolved:o,detection:s}=await Ce(r.source,{name:r.options?.name});return A({success:!0,origin:o.origin,detection:{mode:s.mode,kind:s.kind,name:s.name,mainFile:s.mainFile,compatibilityDate:s.compatibilityDate,bindings:s.bindings,crons:s.crons,warnings:s.warnings,fileCount:s.fileCount,sizeBytes:s.sizeBytes,hasSchema:!!$e(o.files)}})}catch(o){return w(o?.message||"تحلیل پروژه ناموفق بود",o?.status||400)}return tt(a,r)}if(a.method==="GET"&&n==="/api/kv-namespaces")try{let t=U(a);if(!t)return w("توکن API کلادفلر را وارد کن",401);let r=q(e.searchParams.get("account")||a.headers.get("x-cf-account"));if(!r)return w("حساب کلادفلر انتخاب نشده است",400);let o=await ue(t,r);return A({success:!0,namespaces:o})}catch(t){return w(t?.message||"دریافت فضای KV ناموفق بود",t?.status||400)}if(a.method==="POST"&&n==="/api/health"){let t;try{t=await a.json()}catch{return w("بدنهٔ JSON معتبر نیست",400)}let r=String(t?.url||"").trim(),o="";try{o=new URL(r).hostname.toLowerCase()}catch{return w("آدرس معتبر نیست",400)}if(!/^([a-z0-9-]+\.)+(workers|pages)\.dev$/.test(o))return w("فقط آدرس‌های workers.dev و pages.dev مجاز هستند",400);let s=await D(r,{retries:2,delayMs:3e3});return A({success:!0,health:s,pending:!s.ok&&s.status===404})}if(a.method==="POST"&&n==="/api/delete")try{let t=await a.json(),r=U(a),o=q(t.accountId),s=String(t.name||"").trim().toLowerCase();return!r||!o||!s?w("توکن، حساب و نام لازم است",400):we.test(s)?(t.mode==="pages"?await E(r,`/accounts/${o}/pages/projects/${encodeURIComponent(s)}`,{method:"DELETE"}):await N(r,o,s),A({success:!0,message:"حذف شد"})):w("نام اسکریپت معتبر نیست",400)}catch(t){return w(t?.message||"حذف ناموفق بود",t?.status||400)}return w("مسیر پیدا نشد",404)}};export{ft as default};
