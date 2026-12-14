// رابط کاربری کنترل سنتر: یک صفحهٔ تک‌فایل، فارسی/RTL، موبایل‌محور، بدون وابستگی خارجی.
// همهٔ متن‌ها با textContent درج می‌شوند (بدون innerHTML) تا XSS ممکن نباشد.
export function renderApp({ brand, nonce }) {
  const safeBrand = String(brand).replace(/[^\w .-]/g, '').slice(0, 40) || 'control';
  return `<!doctype html>
<html lang="fa" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex,nofollow"><meta name="theme-color" content="#0d0a1c">
<title>${safeBrand} · CONTROL CENTER</title>
<style nonce="${nonce}">
:root{--bg:#0d0a1c;--bg2:#120e26;--card:#17122f;--card2:#1d1740;--line:#2a2352;--tx:#f1eeff;--mut:#9a92c9;--ac:#a78bfa;--ac2:#f472b6;--ok:#34d399;--err:#fb7185;--warn:#fbbf24;--btn:linear-gradient(90deg,#c4b5fd,#f472b6);--btnTx:#1a0f3a;--glow:rgba(167,139,250,.18)}
[data-theme=aurora]{--bg:#06141a;--bg2:#08202a;--card:#0b2a35;--card2:#0f3644;--line:#14505f;--tx:#e6fffb;--mut:#86bdc0;--ac:#2dd4bf;--ac2:#22d3ee;--btn:linear-gradient(90deg,#5eead4,#22d3ee);--btnTx:#032a2e;--glow:rgba(45,212,191,.16)}
[data-theme=neon]{--bg:#0a0f08;--bg2:#10190b;--card:#141f0e;--card2:#1b2a12;--line:#2d4a1c;--tx:#f2ffe6;--mut:#9dbd86;--ac:#a3e635;--ac2:#facc15;--btn:linear-gradient(90deg,#bef264,#facc15);--btnTx:#1a2406;--glow:rgba(163,230,53,.16)}
[data-theme=light]{--bg:#f5f3ff;--bg2:#ece8ff;--card:#ffffff;--card2:#f4f1ff;--line:#ddd6fe;--tx:#1e1b3a;--mut:#6b6598;--ac:#7c3aed;--ac2:#db2777;--ok:#059669;--err:#e11d48;--warn:#b45309;--btn:linear-gradient(90deg,#7c3aed,#db2777);--btnTx:#fff;--glow:rgba(124,58,237,.12)}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
html,body{margin:0}body{background:var(--bg);color:var(--tx);font:15px/1.75 Tahoma,Vazirmatn,system-ui,sans-serif;min-height:100vh;background-image:radial-gradient(circle at 80% -10%,var(--glow),transparent 45%),radial-gradient(circle at 0% 100%,var(--glow),transparent 40%)}
button,input,select,textarea{font:inherit;color:inherit}
header.top{position:sticky;top:0;z-index:20;display:flex;align-items:center;gap:8px;padding:10px 14px;padding-top:calc(10px + env(safe-area-inset-top,0px));background:color-mix(in srgb,var(--bg) 88%,transparent);backdrop-filter:blur(12px);border-bottom:1px solid var(--line)}
.brand{flex:1;line-height:1.2}.brand b{display:block;font-size:17px}.brand small{letter-spacing:.32em;font-size:10px;color:var(--mut)}
.ibtn{width:42px;height:42px;border-radius:13px;border:1px solid var(--line);background:var(--card);display:grid;place-items:center;cursor:pointer;font-size:18px}
.logo{width:42px;height:42px;border-radius:13px;background:#0b0d08;border:1px solid var(--line);display:grid;place-items:center;font-size:20px;color:#bef264}
main{max-width:760px;margin:0 auto;padding:16px 14px 90px}
h1{font-size:25px;margin:6px 0 4px}p.sub{color:var(--mut);margin:0 0 16px}
.card{background:linear-gradient(180deg,var(--card),var(--card2));border:1px solid var(--line);border-radius:20px;padding:16px;margin-bottom:14px}
.card h3{margin:0 0 6px;font-size:16px}.muted{color:var(--mut);font-size:13px}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;background:var(--btn);color:var(--btnTx);border:0;border-radius:14px;padding:11px 18px;font-weight:700;cursor:pointer}
.btn.ghost{background:transparent;color:var(--ac);border:1px solid var(--line)}.btn.danger{background:transparent;color:var(--err);border:1px solid var(--err)}
.btn.sm{padding:7px 12px;font-size:13px;border-radius:11px}.btn:disabled{opacity:.5;cursor:default}.btn.full{width:100%}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}.row.sp{justify-content:space-between}
label.l{display:block;font-size:13px;color:var(--mut);margin:12px 0 5px}
input.i,select.i,textarea.i{width:100%;background:var(--bg);border:1px solid var(--line);border-radius:13px;padding:11px 13px;direction:ltr;text-align:left;outline:0}
input.i:focus,select.i:focus,textarea.i:focus{border-color:var(--ac)}textarea.i{min-height:96px;font-family:ui-monospace,monospace;font-size:12.5px}
.stat{display:grid;grid-template-columns:repeat(2,1fr);gap:12px}
.stat .card{margin:0;text-align:right}.stat b{display:block;font-size:30px;line-height:1.1}.stat span{color:var(--mut);font-size:13px}
.chip{display:inline-block;padding:2px 10px;border-radius:999px;font-size:12px;border:1px solid var(--line);color:var(--mut)}
.chip.ok{color:var(--ok);border-color:var(--ok)}.chip.err{color:var(--err);border-color:var(--err)}.chip.warn{color:var(--warn);border-color:var(--warn)}
.steps{display:flex;align-items:center;gap:6px;margin:6px 0 16px}.steps i{flex:1;height:2px;background:var(--line)}
.dot{width:38px;height:38px;border-radius:12px;display:grid;place-items:center;border:1px solid var(--line);background:var(--card);font-size:14px}.dot.on{background:var(--btn);color:var(--btnTx);border:0}.dot.done{color:var(--ok);border-color:var(--ok)}
.src{display:block;width:100%;text-align:right;border:1px solid var(--line);background:var(--bg);border-radius:16px;padding:12px;margin-bottom:10px;cursor:pointer}.src.on{border-color:var(--ac);box-shadow:0 0 0 2px var(--glow)}
.src b{display:block}.src span{font-size:13px;color:var(--mut)}
.log{font:12.5px/1.9 ui-monospace,monospace;direction:rtl;max-height:300px;overflow:auto;background:var(--bg);border:1px solid var(--line);border-radius:14px;padding:10px}
.log .ok{color:var(--ok)}.log .err{color:var(--err)}.log .warn{color:var(--warn)}.log .step{color:var(--ac)}
a{color:var(--ac);word-break:break-all}.mono{direction:ltr;text-align:left;font-family:ui-monospace,monospace;font-size:12.5px;word-break:break-all}
.empty{text-align:center;padding:28px 10px;color:var(--mut)}
.act{display:flex;gap:10px;padding:10px 0;border-bottom:1px solid var(--line)}.act:last-child{border:0}
.act em{font-style:normal;font-size:12px;color:var(--mut)}
nav.drawer{position:fixed;inset:0;z-index:40;display:none}nav.drawer.open{display:block}
nav.drawer .bk{position:absolute;inset:0;background:rgba(0,0,0,.55)}
nav.drawer .pn{position:absolute;top:0;bottom:0;right:0;width:min(86vw,320px);background:var(--bg2);border-left:1px solid var(--line);padding:16px;display:flex;flex-direction:column;overflow:auto;padding-top:calc(16px + env(safe-area-inset-top,0px))}
.nv{display:flex;align-items:center;gap:12px;padding:12px;border-radius:14px;cursor:pointer;border:1px solid transparent;background:none;width:100%;text-align:right}
.nv small{color:var(--mut);width:22px}.nv.on{background:var(--card2);border-color:var(--ac)}
.modal{position:fixed;inset:0;z-index:60;display:none;align-items:flex-end;justify-content:center;background:rgba(0,0,0,.6)}.modal.open{display:flex}
.modal .box{width:100%;max-width:560px;max-height:88vh;overflow:auto;background:var(--bg2);border:1px solid var(--line);border-radius:22px 22px 0 0;padding:18px;padding-bottom:calc(18px + env(safe-area-inset-bottom,0px))}
.themes{display:grid;grid-template-columns:repeat(2,1fr);gap:10px}.themes button{border:1px solid var(--line);background:var(--card);border-radius:14px;padding:12px;cursor:pointer;text-align:right}
.toast{position:fixed;bottom:calc(18px + env(safe-area-inset-bottom,0px));left:50%;transform:translateX(-50%);z-index:80;background:var(--card2);border:1px solid var(--ac);padding:10px 16px;border-radius:14px;max-width:90vw}
.auth{max-width:420px;margin:8vh auto 0}.tabs{display:flex;gap:6px;margin-bottom:6px}.tabs button{flex:1}
@media(min-width:760px){.stat{grid-template-columns:repeat(4,1fr)}}
</style></head><body data-theme="zed">
<header class="top" id="top" hidden>
  <button class="ibtn" id="menu" aria-label="منو">☰</button>
  <button class="ibtn" id="themeBtn" aria-label="تم">🎨</button>
  <button class="ibtn" id="backupBtn" aria-label="بکاپ">🗄</button>
  <div class="brand"><b>${safeBrand}</b><small>CONTROL CENTER</small></div>
  <div class="logo">☁</div>
</header>
<nav class="drawer" id="drawer"><div class="bk" id="dbk"></div><div class="pn" id="dpn"></div></nav>
<main id="view"></main>
<div class="modal" id="modal"><div class="box" id="mbox"></div></div>
<script nonce="${nonce}">
(function(){
'use strict';
var $=function(i){return document.getElementById(i)};
var state={user:null,session:null,view:'dashboard',tokens:[],sources:[],wiz:null};
var NAV=[['dashboard','داشبورد'],['tokens','توکن‌ها'],['deploy','استقرار جدید'],['workers','ورکرها'],['logs','لاگ‌ها'],['guide','راهنما']];
var FA='۰۱۲۳۴۵۶۷۸۹';
function fa(n){return String(n).replace(/\\d/g,function(d){return FA[d]})}
function el(tag,attrs,kids){var e=document.createElement(tag);
  if(attrs)for(var k in attrs){var v=attrs[k];if(v==null||v===false)continue;
    if(k==='class')e.className=v;else if(k==='text')e.textContent=v;else if(k.slice(0,2)==='on')e.addEventListener(k.slice(2),v);else e.setAttribute(k,v===true?'':v)}
  (kids||[]).flat(Infinity).forEach(function(c){if(c==null||c===false)return;e.appendChild(typeof c==='string'?document.createTextNode(c):c)});return e}
function toast(msg){var t=el('div',{class:'toast',text:msg});document.body.appendChild(t);setTimeout(function(){t.remove()},3200)}
function when(ms){if(!ms)return '—';try{return new Date(ms).toLocaleString('fa-IR')}catch(e){return String(ms)}}
async function api(method,path,body){
  var opt={method:method,headers:{'x-cc':'1'},credentials:'same-origin'};
  if(body!==undefined){opt.headers['content-type']='application/json';opt.body=JSON.stringify(body)}
  var r=await fetch(path,opt);var j={};try{j=await r.json()}catch(e){}
  if(r.status===401&&path!=='/api/login'&&path!=='/api/register'){state.user=null;await boot();throw new Error(j.message||'ورود لازم است')}
  if(!r.ok||j.success===false)throw new Error(j.message||('خطا '+r.status));return j}
function setTheme(t){document.body.setAttribute('data-theme',t);try{localStorage.setItem('cc-theme',t)}catch(e){}}
try{var st=localStorage.getItem('cc-theme');if(st)document.body.setAttribute('data-theme',st)}catch(e){}

// ── مودال و منو ──
function openModal(nodes){var b=$('mbox');b.textContent='';nodes.forEach(function(n){b.appendChild(n)});$('modal').classList.add('open')}
function closeModal(){$('modal').classList.remove('open')}
$('modal').addEventListener('click',function(e){if(e.target===$('modal'))closeModal()});
function drawer(open){$('drawer').classList.toggle('open',open)}
$('menu').onclick=function(){buildDrawer();drawer(true)};$('dbk').onclick=function(){drawer(false)};
function buildDrawer(){var p=$('dpn');p.textContent='';
  var nav=NAV.slice();if(state.user&&state.user.role==='admin')nav.push(['users','کاربران']);
  nav.forEach(function(n,i){p.appendChild(el('button',{class:'nv'+(state.view===n[0]?' on':''),onclick:function(){go(n[0]);drawer(false)}},[el('small',{text:fa('0'+(i+1))}),el('span',{text:n[1]})]))});
  p.appendChild(el('div',{style:'flex:1'}));
  p.appendChild(el('div',{class:'muted mono',text:state.user?state.user.email:''}));
  p.appendChild(el('button',{class:'btn ghost sm',style:'margin-top:8px',onclick:function(){drawer(false);passwordModal()},text:'تغییر رمز'}));
  p.appendChild(el('button',{class:'btn danger sm',style:'margin-top:8px',onclick:async function(){try{await api('POST','/api/logout',{})}catch(e){}state.user=null;await boot()},text:'خروج از حساب'}));
}
$('themeBtn').onclick=function(){
  var list=[['zed','پیش‌فرض بنفش و صورتی'],['aurora','Aurora فیروزه‌ای'],['neon','Neon Lime سبز فسفری'],['light','Light روشن']];
  openModal([el('h3',{text:'تم برنامه'}),el('div',{class:'themes'},list.map(function(t){return el('button',{onclick:function(){setTheme(t[0]);closeModal()}},[el('b',{text:t[1]})])}))]);
};
$('backupBtn').onclick=function(){
  var chk=el('input',{type:'checkbox',id:'bkTok'});var file=el('input',{type:'file',accept:'application/json',class:'i'});
  openModal([el('h3',{text:'بکاپ و بازیابی'}),
    el('p',{class:'muted',text:'بکاپ شامل ورکرها و تنظیمات است. توکن‌ها فقط اگر تیک بزنی داخل فایل می‌آیند (متن ساده؛ فایل را امن نگه دار).'}),
    el('label',{class:'row'},[chk,el('span',{text:'شامل توکن‌های کلادفلر'})]),
    el('a',{class:'btn full',style:'margin-top:10px;text-decoration:none',id:'bkDl',href:'#',onclick:async function(e){e.preventDefault();
      try{var r=await fetch('/api/backup?tokens='+(chk.checked?1:0),{credentials:'same-origin'});var b=await r.blob();var u=URL.createObjectURL(b);var a=el('a',{href:u,download:'center-backup.json'});document.body.appendChild(a);a.click();a.remove();setTimeout(function(){URL.revokeObjectURL(u)},4000)}catch(x){toast('دانلود ناموفق بود')}},text:'دانلود بکاپ (JSON)'}),
    el('label',{class:'l',text:'بازیابی از فایل بکاپ'}),file,
    el('button',{class:'btn ghost full',style:'margin-top:10px',onclick:async function(){
      if(!file.files[0])return toast('فایل را انتخاب کن');
      try{var data=JSON.parse(await file.files[0].text());var j=await api('POST','/api/restore',{data:data});toast('بازیابی شد: '+fa(j.tokensAdded)+' توکن، '+fa(j.workersAdded)+' ورکر');closeModal();go(state.view)}catch(x){toast(x.message)}
    },text:'بازیابی'})]);
};
function passwordModal(){
  var o=el('input',{class:'i',type:'password',placeholder:'رمز فعلی'});var n=el('input',{class:'i',type:'password',placeholder:'رمز جدید (حداقل ۱۰ نویسه، حرف و عدد)'});
  openModal([el('h3',{text:'تغییر رمز عبور'}),o,el('div',{style:'height:8px'}),n,
    el('button',{class:'btn full',style:'margin-top:12px',onclick:async function(){try{await api('POST','/api/password',{oldPassword:o.value,newPassword:n.value});toast('رمز عوض شد');closeModal()}catch(e){toast(e.message)}},text:'ذخیره'})]);
}

// ── ورود / ثبت‌نام ──
function authView(){
  var s=state.session||{};var mode=s.needsSetup?'register':'login';
  var v=$('view');v.textContent='';$('top').hidden=true;
  var email=el('input',{class:'i',type:'email',placeholder:'email@example.com',autocomplete:'username'});
  var pw=el('input',{class:'i',type:'password',placeholder:'رمز عبور',autocomplete:mode==='login'?'current-password':'new-password'});
  var key=el('input',{class:'i',type:'password',placeholder:'کلید نصب (Setup Key)'});
  var msg=el('div',{class:'muted',style:'min-height:22px;margin-top:8px'});
  var card=el('div',{class:'card'});
  function render(){card.textContent='';
    card.appendChild(el('div',{class:'tabs'},[
      el('button',{class:'btn sm '+(mode==='login'?'':'ghost'),onclick:function(){mode='login';render()},text:'ورود'}),
      (s.needsSetup||s.registrationOpen)?el('button',{class:'btn sm '+(mode==='register'?'':'ghost'),onclick:function(){mode='register';render()},text:s.needsSetup?'ساخت ادمین':'ثبت‌نام'}):null]));
    if(s.needsSetup&&mode==='register')card.appendChild(el('p',{class:'muted',text:'اولین حسابی که ساخته شود «ادمین» است.'+(s.setupKeyRequired?' کلید نصب را از نتیجهٔ نصب (راه‌انداز) بردار.':'')}));
    card.appendChild(el('label',{class:'l',text:'ایمیل'}));card.appendChild(email);
    card.appendChild(el('label',{class:'l',text:'رمز عبور'}));card.appendChild(pw);
    if(s.needsSetup&&s.setupKeyRequired&&mode==='register'){card.appendChild(el('label',{class:'l',text:'کلید نصب'}));card.appendChild(key)}
    card.appendChild(msg);
    card.appendChild(el('button',{class:'btn full',style:'margin-top:8px',onclick:submit,text:mode==='login'?'ورود':'ساخت حساب'}));
  }
  async function submit(){msg.textContent='';
    try{var j=await api('POST',mode==='login'?'/api/login':'/api/register',{email:email.value,password:pw.value,setupKey:key.value});state.user=j.user;await boot()}
    catch(e){msg.textContent=e.message;msg.className='err'}}
  render();
  v.appendChild(el('div',{class:'auth'},[el('h1',{text:'CONTROL CENTER'}),el('p',{class:'sub',text:'ورود به مرکز کنترل استقرار'}),card]));
}

// ── ناوبری ──
async function go(view){state.view=view;state.wiz=null;var v=$('view');v.textContent='';
  try{
    if(view==='dashboard')await dashboardView();else if(view==='tokens')await tokensView();else if(view==='deploy')await deployView();
    else if(view==='workers')await workersView();else if(view==='logs')await logsView();else if(view==='guide')guideView();else if(view==='users')await usersView();
  }catch(e){v.appendChild(el('div',{class:'card'},[el('b',{class:'err',text:e.message})]))}
  window.scrollTo(0,0)}
function head(title,sub,action){return [el('div',{class:'row sp'},[el('h1',{text:title}),action||null]),sub?el('p',{class:'sub',text:sub}):null]}
function put(nodes){var v=$('view');nodes.flat().forEach(function(n){if(n)v.appendChild(n)})}

async function dashboardView(){
  var d=await api('GET','/api/dashboard');
  put([head('داشبورد','سلام '+state.user.email.split('@')[0]+' 👋 خوش برگشتی!',el('button',{class:'btn sm',onclick:function(){go('deploy')},text:'+ استقرار جدید'})),
    el('div',{class:'stat'},[
      el('div',{class:'card'},[el('b',{text:fa(d.tokens)}),el('span',{text:'توکن‌های کلودفلر'})]),
      el('div',{class:'card'},[el('b',{text:fa(d.workers.total)}),el('span',{text:'ورکرهای مستقر'})]),
      el('div',{class:'card'},[el('b',{class:'ok',style:'color:var(--ok)',text:fa(d.workers.ok)}),el('span',{text:'سالم'})]),
      el('div',{class:'card'},[el('b',{style:'color:var(--err)',text:fa(d.workers.error)}),el('span',{text:'ناموفق'})])]),
    d.tokens===0?el('div',{class:'card',style:'margin-top:14px'},[el('h3',{text:'شروع کار'}),el('p',{class:'muted',text:'اول یک توکن کلودفلر اضافه کن، بعد اولین ورکر را بساز.'}),el('button',{class:'btn',onclick:function(){go('tokens')},text:'۱. افزودن توکن'})]):null,
    el('div',{class:'card',style:'margin-top:14px'},[el('h3',{text:'فعالیت‌های اخیر'}),
      d.recent.length?el('div',{},d.recent.map(actRow)):el('div',{class:'empty',text:'هنوز فعالیتی ثبت نشده'})])]);
}
function actRow(a){var icon={token:'🔑',deploy:'🚀',auth:'👤',system:'⚙'}[a.kind]||'•';
  return el('div',{class:'act'},[el('span',{text:icon}),el('div',{},[el('div',{text:a.title}),a.detail?el('div',{class:'muted mono',text:a.detail}):null,el('em',{text:when(a.created_at)})])])}

async function tokensView(){
  var t=await api('GET','/api/tokens');state.tokens=t.tokens;
  var addBox=el('div');
  put([head('توکن‌های کلودفلر','توکن‌ها رمزنگاری‌شده (AES-GCM) ذخیره می‌شوند.',el('button',{class:'btn sm',onclick:showAdd,text:'+ افزودن توکن'})),addBox,
    el('div',{class:'card'},[el('h3',{text:'دسترسی‌های لازم'}),el('p',{class:'muted',text:'Workers Scripts: Edit · D1: Edit · Workers KV Storage: Edit · Account Settings: Read'}),
      el('a',{href:'https://dash.cloudflare.com/profile/api-tokens',target:'_blank',rel:'noopener noreferrer',text:'ساخت توکن در کلودفلر ←'})]),
    t.tokens.length?t.tokens.map(function(k){return el('div',{class:'card'},[
      el('div',{class:'row sp'},[el('div',{},[el('b',{text:k.label}),el('div',{class:'muted',text:k.accountName})]),el('span',{class:'chip ok',text:'فعال'})]),
      el('div',{class:'muted mono',text:'••••'+k.last4}),el('div',{class:'muted',text:'ساخته شده: '+when(k.createdAt)+(k.lastUsed?' · آخرین استفاده: '+when(k.lastUsed):'')}),
      el('button',{class:'btn danger sm',style:'margin-top:8px',onclick:async function(){if(!confirm('این توکن حذف شود؟'))return;try{await api('DELETE','/api/tokens/'+k.id);go('tokens')}catch(e){toast(e.message)}},text:'حذف'})])})
      :el('div',{class:'card empty',text:'هنوز توکنی اضافه نشده'})]);
  function showAdd(){addBox.textContent='';
    var tok=el('input',{class:'i',type:'password',placeholder:'API Token',autocomplete:'off'});var lab=el('input',{class:'i',placeholder:'نام دلخواه (اختیاری)'});
    var acc=el('select',{class:'i',hidden:true});var msg=el('div',{class:'muted',style:'min-height:20px'});var step=0;
    var b=el('button',{class:'btn full',style:'margin-top:10px',text:'بررسی توکن'});
    b.onclick=async function(){msg.textContent='';msg.className='muted';b.disabled=true;
      try{
        if(step===0){var j=await api('POST','/api/tokens/inspect',{token:tok.value});acc.textContent='';j.accounts.forEach(function(a){acc.appendChild(el('option',{value:a.id,text:a.name}))});
          if(j.accounts.length>1){acc.hidden=false;step=1;b.textContent='ذخیرهٔ توکن'}else{await save()}}
        else await save();
      }catch(e){msg.textContent=e.message;msg.className='err'}finally{b.disabled=false}};
    async function save(){await api('POST','/api/tokens',{token:tok.value,label:lab.value,accountId:acc.value});toast('توکن ذخیره شد');go('tokens')}
    addBox.appendChild(el('div',{class:'card'},[el('h3',{text:'توکن جدید'}),el('label',{class:'l',text:'API Token'}),tok,el('label',{class:'l',text:'نام'}),lab,acc,msg,b]))}
}

async function deployView(existing){
  var tk=await api('GET','/api/tokens');var sr=await api('GET','/api/sources');state.tokens=tk.tokens;state.sources=sr.sources;
  if(!tk.tokens.length){put([head('استقرار جدید','برای استقرار به توکن کلودفلر نیاز داری.'),el('div',{class:'card empty'},[el('p',{text:'ابتدا یک توکن اضافه کن'}),el('button',{class:'btn',onclick:function(){go('tokens')},text:'رفتن به توکن‌ها'})])]);return}
  var rn=await api('GET','/api/random-name');
  var w=state.wiz={step:0,tokenId:tk.tokens[0].id,name:rn.name,source:'panel',adminPassword:rn.password,obfuscate:true,createD1:false,createKV:false,vars:'',repo:'',branch:'',path:'',ghToken:'',url:'',upload:null};
  renderWiz();
}
function renderWiz(){var v=$('view');v.textContent='';var w=state.wiz;
  put([head('استقرار ورکر جدید','ورکر خودکار دریافت، D1/KV ساخته و روی کلودفلر مستقر می‌شود.'),
    el('div',{class:'steps'},[dotEl(0,'⌨'),el('i'),dotEl(1,'⚙'),el('i'),dotEl(2,'🚀')])]);
  var card=el('div',{class:'card'});v.appendChild(card);
  if(w.step===0){
    card.appendChild(el('label',{class:'l',text:'توکن کلودفلر'}));
    var ts=el('select',{class:'i'},state.tokens.map(function(t){return el('option',{value:t.id,text:t.label+' · '+t.accountName+' (••••'+t.last4+')',selected:t.id===w.tokenId})}));ts.onchange=function(){w.tokenId=ts.value};card.appendChild(ts);
    card.appendChild(el('label',{class:'l',text:'نام ورکر (حروف کوچک، عدد، خط‌تیره)'}));
    var nm=el('input',{class:'i',value:w.name});nm.oninput=function(){w.name=nm.value.trim().toLowerCase()};
    card.appendChild(el('div',{class:'row'},[el('div',{style:'flex:1'},[nm]),el('button',{class:'ibtn',title:'نام تصادفی',onclick:async function(){var r=await api('GET','/api/random-name');w.name=r.name;nm.value=r.name},text:'⟳'})]));
    card.appendChild(el('label',{class:'l',text:'منبع ورکر'}));
    state.sources.forEach(function(s){card.appendChild(el('button',{class:'src'+(w.source===s.id?' on':''),onclick:function(){w.source=s.id;renderWiz()}},[el('b',{text:s.label}),el('span',{text:s.desc}),el('div',{},s.badges.map(function(b){return el('span',{class:'chip',style:'margin-left:4px',text:b})}))]))});
    card.appendChild(el('button',{class:'btn full',onclick:function(){if(!/^[a-z0-9][a-z0-9-]{0,53}$/.test(w.name))return toast('نام ورکر معتبر نیست');w.step=1;renderWiz()},text:'مرحلهٔ بعد'}));
  }else if(w.step===1){
    if(w.source==='edgetunnel'){card.appendChild(el('label',{class:'l',text:'رمز ادمین (ADMIN)'}));var ap=el('input',{class:'i',value:w.adminPassword});ap.oninput=function(){w.adminPassword=ap.value};card.appendChild(ap);card.appendChild(el('p',{class:'muted',text:'پنل بعد از استقرار روی /admin باز می‌شود.'}))}
    if(w.source==='github'){
      [['repo','مخزن (owner/repo یا لینک github.com/…/tree/main/پوشه)','owner/repo'],['branch','برنچ (خالی = پیش‌فرض)','main'],['path','پوشهٔ داخل مخزن (اختیاری)','alis-tune/panel'],['ghToken','توکن گیت‌هاب (فقط مخزن خصوصی)','ghp_…']].forEach(function(f){card.appendChild(el('label',{class:'l',text:f[1]}));var i=el('input',{class:'i',placeholder:f[2],value:w[f[0]],type:f[0]==='ghToken'?'password':'text'});i.oninput=function(){w[f[0]]=i.value.trim()};card.appendChild(i)})}
    if(w.source==='url'){card.appendChild(el('label',{class:'l',text:'آدرس فایل ورکر (https)'}));var u=el('input',{class:'i',placeholder:'https://…/_worker.js',value:w.url});u.oninput=function(){w.url=u.value.trim()};card.appendChild(u)}
    if(w.source==='upload'){card.appendChild(el('label',{class:'l',text:'فایل ورکر (.js) یا زیپ پروژه'}));var f=el('input',{class:'i',type:'file',accept:'.js,.mjs,.zip'});f.onchange=function(){readUpload(f.files[0])};card.appendChild(f);
      if(w.upload)card.appendChild(el('p',{class:'muted',text:'انتخاب شد: '+w.upload.name}))}
    if(w.source==='github'||w.source==='url'||w.source==='upload'){
      var d1=el('input',{type:'checkbox'});d1.checked=w.createD1;d1.onchange=function(){w.createD1=d1.checked};
      var kv=el('input',{type:'checkbox'});kv.checked=w.createKV;kv.onchange=function(){w.createKV=kv.checked};
      card.appendChild(el('label',{class:'row',style:'margin-top:12px'},[d1,el('span',{text:'ساخت D1 و وصل با نام DB'})]));
      card.appendChild(el('label',{class:'row'},[kv,el('span',{text:'ساخت KV و وصل با نام KV'})]))}
    card.appendChild(el('label',{class:'l',text:'متغیرهای محیطی اضافه (هر خط NAME=value)'}));
    var va=el('textarea',{class:'i',placeholder:'PROXYIP=1.2.3.4'});va.value=w.vars;va.oninput=function(){w.vars=va.value};card.appendChild(va);
    var ob=el('input',{type:'checkbox'});ob.checked=w.obfuscate;ob.onchange=function(){w.obfuscate=ob.checked};
    card.appendChild(el('label',{class:'row',style:'margin-top:12px'},[ob,el('span',{text:'مبهم‌سازی منحصربه‌فرد این استقرار'})]));
    card.appendChild(el('div',{class:'row',style:'margin-top:14px'},[el('button',{class:'btn ghost',onclick:function(){w.step=0;renderWiz()},text:'قبلی'}),el('button',{class:'btn',style:'flex:1',onclick:function(){w.step=2;renderWiz()},text:'بررسی و استقرار'})]));
  }else{
    var tkn=state.tokens.find(function(t){return t.id===w.tokenId})||{};var src=state.sources.find(function(s){return s.id===w.source})||{};
    card.appendChild(el('h3',{text:'خلاصه استقرار'}));
    [['نام ورکر',w.name],['حساب',tkn.accountName],['منبع',src.label],['مبهم‌سازی',w.obfuscate?'روشن':'خاموش']].forEach(function(r){card.appendChild(el('div',{class:'row sp',style:'padding:6px 0;border-bottom:1px solid var(--line)'},[el('span',{class:'muted',text:r[0]}),el('b',{text:String(r[1]||'—')})]))});
    var logBox=el('div',{class:'log',hidden:true,style:'margin-top:12px'});var res=el('div',{style:'margin-top:12px'});
    var go1=el('button',{class:'btn full',style:'margin-top:14px',text:'استقرار ورکر'});
    go1.onclick=function(){runDeploy(go1,logBox,res,'/api/deploy',buildPayload(w),function(){})};
    card.appendChild(el('button',{class:'btn ghost',style:'margin-top:10px',onclick:function(){w.step=1;renderWiz()},text:'قبلی'}));
    card.appendChild(go1);card.appendChild(logBox);card.appendChild(res);
  }
}
function dotEl(i,icon){var w=state.wiz;return el('div',{class:'dot'+(w.step===i?' on':(w.step>i?' done':'')),text:w.step>i?'✓':icon})}
function parseVars(text){var out=[];String(text||'').split('\\n').forEach(function(l){var i=l.indexOf('=');if(i>0){var n=l.slice(0,i).trim(),v=l.slice(i+1).trim();if(/^[A-Za-z_][A-Za-z0-9_]*$/.test(n))out.push({name:n,value:v})}});return out}
function buildPayload(w){
  var source={id:w.source};
  if(w.source==='github'){source.repo=w.repo;source.branch=w.branch;source.path=w.path;source.ghToken=w.ghToken}
  if(w.source==='url')source.url=w.url;
  if(w.source==='upload'&&w.upload){source.type=w.upload.type;if(w.upload.type==='zip')source.base64=w.upload.data;else{source.content=w.upload.data;source.fileName=w.upload.name}}
  return {tokenId:w.tokenId,name:w.name,source:source,settings:{adminPassword:w.adminPassword,obfuscate:w.obfuscate,createD1:w.createD1,createKV:w.createKV,vars:parseVars(w.vars)}};
}
function readUpload(file){if(!file)return;var w=state.wiz;var isZip=/\\.zip$/i.test(file.name);var fr=new FileReader();
  fr.onload=function(){if(isZip){var s=String(fr.result);w.upload={type:'zip',name:file.name,data:s.slice(s.indexOf(',')+1)}}else w.upload={type:'text',name:file.name,data:String(fr.result)};renderWiz()};
  if(isZip)fr.readAsDataURL(file);else fr.readAsText(file)}
function logLine(box,level,text){box.hidden=false;var d=el('div',{class:level,text:({ok:'✓ ',err:'✗ ',warn:'! ',step:'… '}[level]||'')+text});box.appendChild(d);box.scrollTop=1e9}
async function runDeploy(btn,logBox,res,path,payload,after){
  btn.disabled=true;logBox.textContent='';res.textContent='';logLine(logBox,'step','در حال استقرار…');
  try{
    var r=await fetch(path,{method:'POST',credentials:'same-origin',headers:{'x-cc':'1','content-type':'application/json'},body:JSON.stringify(payload)});
    if(!r.ok&&!(r.headers.get('content-type')||'').includes('ndjson')){var j=await r.json().catch(function(){return {}});throw new Error(j.message||('خطا '+r.status))}
    var reader=r.body.getReader();var dec=new TextDecoder();var buf='';var final=null;
    for(;;){var c=await reader.read();if(c.done)break;buf+=dec.decode(c.value,{stream:true});var lines=buf.split('\\n');buf=lines.pop();
      lines.forEach(function(l){if(!l.trim())return;var m;try{m=JSON.parse(l)}catch(e){return}if(m.type==='log')logLine(logBox,m.level,m.text);else if(m.type==='result')final=m})}
    if(!final)throw new Error('پاسخی از سرور نیامد');
    if(!final.success){logLine(logBox,'err',final.message||'استقرار ناموفق بود');return}
    logLine(logBox,'ok',final.message);
    res.appendChild(el('div',{class:'card'},[el('h3',{text:'ورکر با موفقیت مستقر شد!'}),
      el('div',{class:'muted',text:'آدرس ورکر'}),el('a',{href:final.url,target:'_blank',rel:'noopener noreferrer',class:'mono',text:final.url}),
      final.panelUrl?el('div',{},[el('div',{class:'muted',style:'margin-top:8px',text:'لینک خصوصی پنل (ذخیره‌اش کن)'}),el('a',{href:final.panelUrl,target:'_blank',rel:'noopener noreferrer',class:'mono',text:final.panelUrl})]):null,
      (final.credentials||[]).map(function(c){return el('div',{style:'margin-top:8px'},[el('div',{class:'muted',text:c.label}),el('div',{class:'mono',text:c.value})])}),
      el('button',{class:'btn full',style:'margin-top:12px',onclick:function(){go('workers')},text:'مشاهدهٔ ورکرها'})]));
    if(after)after(final);
  }catch(e){logLine(logBox,'err',e.message)}finally{btn.disabled=false}
}

async function workersView(){
  var j=await api('GET','/api/workers');
  var chk=el('button',{class:'btn ghost sm',onclick:async function(){chk.disabled=true;try{await api('POST','/api/workers/check-all',{});go('workers')}catch(e){toast(e.message);chk.disabled=false}},text:'بررسی همه'});
  put([head('ورکرها','مدیریت ورکرهای مستقرشده',el('div',{class:'row'},[chk,el('button',{class:'btn sm',onclick:function(){go('deploy')},text:'+ جدید'})]))]);
  if(!j.workers.length){put([el('div',{class:'card empty'},[el('p',{text:'هنوز ورکری مستقر نشده'}),el('button',{class:'btn',onclick:function(){go('deploy')},text:'شروع استقرار'})])]);return}
  j.workers.forEach(function(w){
    var logBox=el('div',{class:'log',hidden:true,style:'margin-top:10px'});
    var st=w.status==='ok'?['سالم','ok']:(w.status==='error'?['خطا','err']:['نامشخص','warn']);
    var card=el('div',{class:'card'},[
      el('div',{class:'row sp'},[el('b',{text:w.name}),el('span',{class:'chip '+st[1],text:st[0]+(w.lastHttp?' · '+fa(w.lastHttp):'')})]),
      el('div',{class:'muted',text:w.sourceLabel+(w.hasD1?' · D1':'')+(w.hasKV?' · KV':'')}),
      el('a',{href:w.url,target:'_blank',rel:'noopener noreferrer',class:'mono',text:w.url}),
      w.panelUrl?el('div',{},[el('div',{class:'muted',style:'margin-top:6px',text:'لینک پنل'}),el('a',{href:w.panelUrl,target:'_blank',rel:'noopener noreferrer',class:'mono',text:w.panelUrl})]):null,
      el('div',{class:'muted',text:'آخرین بررسی: '+when(w.lastCheck)}),
      el('div',{class:'row',style:'margin-top:10px'},[
        el('button',{class:'btn ghost sm',onclick:async function(){try{await api('POST','/api/workers/'+w.id+'/check',{});go('workers')}catch(e){toast(e.message)}},text:'بررسی'}),
        el('button',{class:'btn ghost sm',onclick:function(b){var btn=b.currentTarget;runDeploy(btn,logBox,card.querySelector('.res'),'/api/workers/'+w.id+'/update',{},function(){go('workers')})},text:'بروزرسانی'}),
        (w.sourceLabel&&!w.panelUrl&&w.hasD1)?el('button',{class:'btn ghost sm',onclick:async function(){try{await api('POST','/api/workers/'+w.id+'/panel',{});go('workers')}catch(e){toast(e.message)}},text:'پیدا کردن مسیر پنل'}):null,
        el('button',{class:'btn danger sm',onclick:async function(){
          if(!confirm('ورکر «'+w.name+'» حذف شود؟'))return;var res=(w.hasD1||w.hasKV)?confirm('D1 و KV ساخته‌شده برای آن هم حذف شود؟ (تأیید = حذف، لغو = نگه داشتن)'):false;
          try{var r=await api('DELETE','/api/workers/'+w.id,{deleteResources:res});toast((r.notes||[]).join(' · '));go('workers')}catch(e){toast(e.message)}},text:'حذف'})]),
      logBox,el('div',{class:'res'})]);
    put([card])});
}

async function logsView(){
  var kind=state.logKind||'';var box=el('div',{class:'card'});
  var tabs=el('div',{class:'row',style:'margin-bottom:12px'},[['','همه'],['token','توکن‌ها'],['deploy','استقرارها'],['auth','حساب']].map(function(t){return el('button',{class:'btn sm '+(t[0]===kind?'':'ghost'),onclick:function(){state.logKind=t[0];go('logs')},text:t[1]})}));
  put([head('لاگ‌های فعالیت','تاریخچهٔ فعالیت‌های انجام‌شده'),tabs,box]);
  var j=await api('GET','/api/activity'+(kind?('?kind='+kind):''));
  box.appendChild(j.activity.length?el('div',{},j.activity.map(actRow)):el('div',{class:'empty',text:'هنوز فعالیتی ثبت نشده'}));
}
function guideView(){
  var steps=[['ورود / ثبت‌نام','اولین حساب ادمین است (با کلید نصب). بقیه فقط وقتی ثبت‌نام باز باشد می‌توانند حساب بسازند.'],
    ['افزودن توکن کلودفلر','از داشبورد کلودفلر توکنی با Workers Scripts: Edit، D1: Edit، Workers KV Storage: Edit و Account Settings: Read بساز و در «توکن‌ها» ثبت کن.'],
    ['استقرار ورکر','«استقرار جدید» ← نام و منبع (پنل ALIREZA TUNE، edgetunnel، مخزن گیت‌هاب یا فایل) ← بررسی و استقرار. لاگ زنده نمایش داده می‌شود.'],
    ['مدیریت ورکرها','در «ورکرها» وضعیت را بررسی، بروزرسانی (با همان D1 و KV)، لینک پنل را پیدا یا ورکر را حذف کن.'],
    ['بکاپ','از دکمهٔ 🗄 بالای صفحه بکاپ بگیر؛ توکن‌ها فقط اگر خودت بخواهی داخل فایل می‌آیند.'],
    ['نکات امنیتی','رمز و لینک پنل‌ها را خصوصی نگه دار. توکن را با حداقل دسترسی بساز و اگر لو رفت از «توکن‌ها» حذفش کن.']];
  put([head('راهنما','مسیر کامل کار با کنترل سنتر'),steps.map(function(s,i){return el('div',{class:'card'},[el('div',{class:'row'},[el('span',{class:'dot on',text:fa(i+1)}),el('b',{text:s[0]})]),el('p',{class:'muted',text:s[1]})])})]);
}
async function usersView(){
  var u=await api('GET','/api/users');var st=await api('GET','/api/settings');
  var reg=el('input',{type:'checkbox'});reg.checked=st.registrationOpen;reg.onchange=async function(){try{await api('POST','/api/settings',{registrationOpen:reg.checked});toast('ذخیره شد')}catch(e){toast(e.message)}};
  put([head('مدیریت کاربران'),el('div',{class:'card'},[el('label',{class:'row'},[reg,el('span',{text:'ثبت‌نام عمومی باز باشد (پیش‌فرض: بسته)'})])]),
    u.users.map(function(x){return el('div',{class:'card'},[el('div',{class:'row sp'},[el('b',{class:'mono',text:x.email}),el('span',{class:'chip '+(x.disabled?'err':'ok'),text:x.role==='admin'?'ادمین':(x.disabled?'غیرفعال':'فعال')})]),
      el('div',{class:'muted',text:when(x.createdAt)}),
      x.id!==state.user.id?el('div',{class:'row',style:'margin-top:8px'},[el('button',{class:'btn ghost sm',onclick:async function(){try{await api('POST','/api/users/'+x.id,{disabled:!x.disabled});go('users')}catch(e){toast(e.message)}},text:x.disabled?'فعال‌سازی':'غیرفعال'}),
        el('button',{class:'btn danger sm',onclick:async function(){if(!confirm('کاربر و همهٔ داده‌هایش حذف شود؟'))return;try{await api('DELETE','/api/users/'+x.id,{});go('users')}catch(e){toast(e.message)}},text:'حذف'})]):null])})]);
}

async function boot(){
  var j=await fetch('/api/session',{credentials:'same-origin'}).then(function(r){return r.json()});state.session=j;state.user=j.user;
  if(!j.user){authView();return}
  $('top').hidden=false;go(state.view);
}
boot();
})();
</script></body></html>`;
}
