'use strict';
// 回放頁和狀態頁共用：登入、API、時間格式。
const $ = id => document.getElementById(id);

// ---------- 時間：一律用 NAS 的時區（/api/health 的 tz），不依賴瀏覽器時區 ----------
// 「哪一天」是 NAS 照它的時區切的；出國時瀏覽器時區不同，時間軸和日期仍要對得上。
let tzFmt = null;
function setTimeZone(tz) {
  const opt = { hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' };
  try { tzFmt = new Intl.DateTimeFormat('en-CA', { ...opt, timeZone: tz || undefined }); }
  catch { tzFmt = new Intl.DateTimeFormat('en-CA', opt); } // 不認得的時區名稱 → 退回瀏覽器時區
}
setTimeZone(); // 拿到 /api/health 之前先用瀏覽器時區
function tparts(t) { // unix 秒 → {year, month, day, hour, minute, second}（字串，補零）
  const o = {};
  for (const p of tzFmt.formatToParts(new Date(t * 1000))) o[p.type] = p.value;
  return o;
}
const ymd = t => { const o = tparts(t); return `${o.year}-${o.month}-${o.day}`; };
const hms = t => { const o = tparts(t); return `${o.hour}:${o.minute}:${o.second}`; };
const today = () => ymd(Date.now() / 1000);
// NAS 時區的 YYYY-MM-DD 00:00 是哪個 unix 秒（先猜 UTC 午夜，再扣掉該時刻的時區偏移，算兩次處理日光節約）
function dayStart(date) {
  const [y, m, d] = date.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d) / 1000;
  const off = t => { const o = tparts(t); return Date.UTC(+o.year, o.month - 1, +o.day, +o.hour, +o.minute, +o.second) / 1000 - t; };
  return guess - off(guess - off(guess));
}
// 新的片段清單是否只在尾端新增（播放位置 off 都沒變）
const appendOnly = (a, b) => b.length >= a.length && a.every((s, i) => b[i].start === s.start && b[i].off === s.off);
const auth = { token: localStorage.getItem('nvr_token') || '' };
const tq = (sep = '?') => auth.token ? sep + 't=' + encodeURIComponent(auth.token) : '';

document.body.insertAdjacentHTML('beforeend', `
<dialog id="login">
  <form method="dialog">
    <p>請輸入密碼（TOKEN）</p>
    <input id="token" type="password" autocomplete="current-password" required>
    <button>登入</button>
    <p id="loginErr" class="err" hidden>密碼錯誤</p>
  </form>
</dialog>`);
$('login').addEventListener('cancel', e => e.preventDefault()); // Esc 不能跳過登入

function login(bad) {
  const d = $('login');
  $('loginErr').hidden = !bad || !auth.token;
  $('token').value = '';
  d.showModal();
  return new Promise(res => d.addEventListener('close', () => {
    auth.token = $('token').value;
    localStorage.setItem('nvr_token', auth.token);
    res();
  }, { once: true }));
}

// 401 → 顯示登入框後重試；404 → null
async function api(path, opt = {}) {
  const r = await fetch(path, { ...opt, headers: auth.token ? { Authorization: 'Bearer ' + auth.token } : {} });
  if (r.status === 401) { await login(true); return api(path, opt); }
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`${path}：${r.status}`);
  return r.json();
}

// 讀 /api/health；需要密碼但還沒存過就先登入
async function health() {
  const h = await fetch('/api/health').then(r => r.json()).catch(() => ({}));
  setTimeZone(h.tz);
  if (h.auth && !auth.token) await login(false);
  return h;
}
