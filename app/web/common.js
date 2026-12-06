'use strict';
// 回放頁和狀態頁共用：登入、API、時間格式。
const $ = id => document.getElementById(id);
const pad = n => String(n).padStart(2, '0');
const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const hms = t => { const d = new Date(t * 1000); return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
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
  if (h.auth && !auth.token) await login(false);
  return h;
}
