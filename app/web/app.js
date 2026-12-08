'use strict';
// 回放頁。時間有兩種：real = 真實 unix 秒；pos = 當天播放清單裡的位置（空檔已壓縮，= video.currentTime）。
const video = $('video'), cv = $('timeline'), ctx = cv.getContext('2d');
const S = {
  cam: '', cams: [], days: [], date: '', segs: [], dayStart: 0, calMonth: '', motion: [],
  hls: null, exportMax: 180, inT: null, outT: null,
  targetPos: null, // 快轉中（還沒 seeked）的目標，畫面先顯示它
};
let span = clamp(Number(localStorage.getItem('nvr_span')) || 3600, 120, 86400); // 時間軸可見範圍（秒）

function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }
function msg(text) { $('msg').hidden = !text; $('msg').textContent = text || ''; }

// ---------- real ↔ pos ----------
function lastIndex(key, v) { // 最後一個 segs[i][key] <= v 的 i，沒有則 -1
  let lo = 0, hi = S.segs.length - 1, ans = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (S.segs[m][key] <= v) { ans = m; lo = m + 1; } else hi = m - 1; }
  return ans;
}
// 落在空檔時：往後找下一段開頭；back=true 則退到上一段結尾
function realToPos(r, back = false) {
  const segs = S.segs, i = lastIndex('start', r);
  if (!segs.length || i < 0) return 0;
  const s = segs[i];
  if (r < s.start + s.dur) return s.off + (r - s.start);
  if (!back && i + 1 < segs.length) return segs[i + 1].off;
  return s.off + s.dur - 0.5;
}
function posToReal(p) {
  const i = Math.max(0, lastIndex('off', p)), s = S.segs[i];
  return s ? s.start + clamp(p - s.off, 0, s.dur) : 0;
}
const curPos = () => S.targetPos ?? video.currentTime;
const nowReal = () => posToReal(curPos());
const dayLen = () => { const s = S.segs.at(-1); return s ? s.off + s.dur : 0; };

// ---------- 快轉佇列：同一時間只送一個 seek，連續操作只執行最新的目標 ----------
let seekBusy = false, seekNext = null;
function seekPos(p) {
  seekNext = S.targetPos = clamp(p, 0, Math.max(0, dayLen() - 0.5));
  draw();
  if (!seekBusy) runSeek();
}
const seekReal = (r, back) => seekPos(realToPos(r, back));
function once(ev, ms) {
  return new Promise(res => {
    const t = setTimeout(res, ms);
    video.addEventListener(ev, () => { clearTimeout(t); res(); }, { once: true });
  });
}
async function runSeek() {
  seekBusy = true;
  while (seekNext !== null) {
    if (video.readyState === 0) await once('loadedmetadata', 10000);
    const p = seekNext;
    seekNext = null;
    const done = once('seeked', 10000);
    video.currentTime = p;
    await done;
  }
  seekBusy = false;
  S.targetPos = null;
  draw();
}
const skip = sec => seekPos(curPos() + sec); // 以播放位置計算，空檔不算時間

// ---------- 載入 ----------
async function init() {
  const h = await health();
  S.exportMax = h.exportMaxMinutes || 180;
  const cams = await api('/api/cameras');
  if (!cams || !cams.length) { msg('還沒有錄影（第一次啟動要等索引掃描完成，約幾分鐘）'); setTimeout(init, 15000); return; }
  S.cams = cams;
  const saved = localStorage.getItem('nvr_cam');
  checkHevc();
  await loadCam(cams.some(c => c.id === saved) ? saved : cams[0].id);
  setInterval(refreshCams, 60000);
}

// ---------- 側欄：攝影機清單 ----------
function renderCams() {
  const now = Date.now() / 1000;
  $('camList').innerHTML = S.cams.map(c => {
    const stale = !c.lastWrite || now - c.lastWrite > STALE;
    return `<li><button data-cam="${esc(c.id)}" class="${c.id === S.cam ? 'on' : ''}" aria-pressed="${c.id === S.cam}" title="最後寫入 ${c.lastWrite ? `${ymd(c.lastWrite)} ${hms(c.lastWrite)}` : '從未'}">
      <span>${esc(c.name)}</span><span class="sub${stale ? ' warn' : ''}">${c.lastWrite ? ago(c.lastWrite) : '從未寫入'}</span>
    </button></li>`;
  }).join('');
  $('osdCam').textContent = S.cams.find(c => c.id === S.cam)?.name || '';
}
async function refreshCams() {
  if (document.hidden) return;
  const cams = await api('/api/cameras').catch(() => null);
  if (cams && cams.length) { S.cams = cams; renderCams(); }
}
$('camList').onclick = e => { const b = e.target.closest('[data-cam]'); if (b && b.dataset.cam !== S.cam) loadCam(b.dataset.cam); };

// ---------- 側欄：月曆（有錄影的日期才能點） ----------
function renderCal() {
  if (!S.calMonth) return;
  const [y, m] = S.calMonth.split('-').map(Number);
  const first = new Date(Date.UTC(y, m - 1, 1)).getUTCDay(), n = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const has = new Set(S.days), td = today(), mm = String(m).padStart(2, '0');
  const cells = ['日', '一', '二', '三', '四', '五', '六'].map(d => `<span class="wd">${d}</span>`);
  for (let i = 0; i < first; i++) cells.push('<span></span>');
  for (let d = 1; d <= n; d++) {
    const date = `${y}-${mm}-${String(d).padStart(2, '0')}`;
    const cls = [has.has(date) && 'has', date === td && 'today', date === S.date && 'on'].filter(Boolean).join(' ');
    cells.push(`<button data-date="${date}" class="${cls}" ${has.has(date) ? '' : 'disabled'} aria-label="${date}${has.has(date) ? '' : '（沒有錄影）'}">${d}</button>`);
  }
  $('cal').innerHTML = cells.join('');
  $('calTitle').textContent = `${y} 年 ${m} 月`;
  const prefix = S.calMonth;
  $('calPrev').disabled = !S.days.length || S.days[0].slice(0, 7) >= prefix;
  $('calNext').disabled = !S.days.length || S.days.at(-1).slice(0, 7) <= prefix;
}
function shiftMonth(n) {
  const [y, m] = S.calMonth.split('-').map(Number), d = new Date(Date.UTC(y, m - 1 + n, 1));
  S.calMonth = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  renderCal();
}
$('calPrev').onclick = () => shiftMonth(-1);
$('calNext').onclick = () => shiftMonth(1);
$('cal').onclick = e => { const b = e.target.closest('[data-date]'); if (b && !b.disabled) loadDay(b.dataset.date); };

async function loadCam(cam) {
  S.cam = cam;
  localStorage.setItem('nvr_cam', cam);
  renderCams();
  const days = await api(`/api/cameras/${encodeURIComponent(cam)}/days`) || [];
  if (S.cam !== cam) return; // 等待期間已切到別台
  S.days = days;
  await loadDay(S.days.includes(S.date) ? S.date : S.days.at(-1));
}

async function loadDay(date, atReal) {
  if (!date) return;
  const cam = S.cam;
  S.date = date;
  S.calMonth = date.slice(0, 7);
  renderCal();
  const i = S.days.indexOf(date);
  $('prevDay').disabled = !S.days.some(d => d < date);
  $('nextDay').disabled = !S.days.some(d => d > date);
  const d = await api(`/api/cameras/${encodeURIComponent(cam)}/day/${date}`);
  if (S.date !== date || S.cam !== cam) return; // 等待期間已切到別天／別台，這次的結果作廢
  if (S.hls) { S.hls.destroy(); S.hls = null; }
  S.motion = [];
  renderEvents(null);
  if (!d) { S.segs = []; msg(i < 0 ? '這天沒有錄影' : '讀取失敗'); draw(); return; }
  msg('');
  S.segs = d.segments;
  S.dayStart = dayStart(date); // NAS 時區的 00:00
  const last = S.segs.at(-1);
  const r = atReal ?? (date === today() ? last.start + last.dur - 60 : S.segs[0].start);
  startPlayer(realToPos(r));
  loadMotion();
}

// ---------- 變動事件 ----------
async function loadMotion() {
  const cam = S.cam, date = S.date;
  const m = await api(`/api/cameras/${encodeURIComponent(cam)}/motion/${date}`).catch(() => null);
  if (!m || S.cam !== cam || S.date !== date) return;
  S.motion = m.events;
  renderEvents(m);
  draw();
}
const thumbUrl = (t, w) => `/api/thumb/${encodeURIComponent(S.cam)}/${Math.round(t)}.jpg?w=${w}${tq('&')}`;
function renderEvents(m) {
  $('motionCount').textContent = m ? m.events.length : '';
  $('motionInfo').textContent = !m ? '' : !m.enabled ? '變動偵測已關閉（MOTION_ENABLED=false）'
    : m.analyzed < m.total ? `分析中：${m.analyzed} / ${m.total} 段` : m.events.length ? '' : '這天沒有偵測到變動';
  $('events').innerHTML = (m?.events || []).map((e, i) => `<li><button data-ev="${i}">
      <img loading="lazy" src="${thumbUrl(e.peak, 160)}" alt="">
      <span><span class="t">${hms(e.start)}</span><br><span class="d">${fmtDur(e.end - e.start)}</span></span>
    </button></li>`).join('');
  curEvent = -1;
}
const fmtDur = s => s < 60 ? `${Math.round(s)} 秒` : `${Math.floor(s / 60)} 分 ${Math.round(s % 60)} 秒`;
$('events').onclick = e => { const b = e.target.closest('[data-ev]'); if (b) seekReal(S.motion[b.dataset.ev].start); };
// 清單上標出目前播放到的事件
let curEvent = -1;
function markEvent() {
  const r = nowReal(), i = S.motion.findIndex(e => r >= e.start && r <= e.end);
  if (i === curEvent) return;
  $('events').querySelector('.on')?.classList.remove('on');
  const b = $('events').querySelector(`[data-ev="${i}"]`);
  if (b) { b.classList.add('on'); b.scrollIntoView({ block: 'nearest' }); }
  curEvent = i;
}
function jumpMotion(dir) {
  const r = nowReal();
  const e = dir > 0 ? S.motion.find(e => e.start > r + 1) : S.motion.findLast(e => e.start < r - 2);
  if (e) seekReal(e.start);
  else { msg(dir > 0 ? '後面沒有變動了' : '前面沒有變動了'); setTimeout(() => msg(''), 1500); }
}
$('prevMotion').onclick = () => jumpMotion(-1);
$('nextMotion').onclick = () => jumpMotion(1);

// 設定：靈敏度與忽略格（16x9），畫面用目前播放的時間
let mask = '';
const paintGrid = () => $('mdGrid').querySelectorAll('div').forEach((d, i) => d.classList.toggle('off', mask[i] === '1'));
$('motionSet').onclick = async () => {
  const st = await api(`/api/cameras/${encodeURIComponent(S.cam)}/motion-settings`);
  if (!st) return;
  mask = st.mask;
  $('mdCam').textContent = S.cams.find(c => c.id === S.cam)?.name || S.cam;
  $('mdImg').src = S.segs.length ? thumbUrl(nowReal(), 640) : '';
  $('mdGrid').innerHTML = '<div></div>'.repeat(st.cols * st.rows);
  paintGrid();
  $('mdSens').value = st.sensitivity;
  $('mdSensVal').textContent = st.sensitivity;
  $('motionDlg').showModal();
};
let painting = null; // 拖曳時統一設成第一格切換後的值
$('mdGrid').addEventListener('pointerdown', e => {
  const i = [...$('mdGrid').children].indexOf(e.target);
  if (i < 0) return;
  painting = mask[i] === '1' ? '0' : '1';
  $('mdGrid').setPointerCapture(e.pointerId);
  paintAt(e);
});
$('mdGrid').addEventListener('pointermove', e => { if (painting) paintAt(e); });
$('mdGrid').addEventListener('pointerup', () => { painting = null; });
function paintAt(e) {
  const r = $('mdGrid').getBoundingClientRect();
  const x = Math.floor((e.clientX - r.left) / r.width * 16), y = Math.floor((e.clientY - r.top) / r.height * 9);
  if (x < 0 || x > 15 || y < 0 || y > 8) return;
  const i = y * 16 + x;
  if (mask[i] === painting) return;
  mask = mask.slice(0, i) + painting + mask.slice(i + 1);
  paintGrid();
}
$('mdSens').oninput = () => { $('mdSensVal').textContent = $('mdSens').value; };
$('mdClear').onclick = () => { mask = '0'.repeat(mask.length); paintGrid(); };
$('motionDlg').addEventListener('close', async () => {
  if ($('motionDlg').returnValue !== 'save') return;
  await api(`/api/cameras/${encodeURIComponent(S.cam)}/motion-settings`, { method: 'PUT', body: JSON.stringify({ sensitivity: Number($('mdSens').value), mask }) });
  loadMotion();
});

function startPlayer(pos, paused = false) {
  const src = `/hls/${encodeURIComponent(S.cam)}/${S.date}.m3u8${tq()}`;
  S.targetPos = pos;
  if (window.Hls && Hls.isSupported()) { // iOS 17.1+ 也走這裡（ManagedMediaSource）
    const h = new Hls({ startPosition: pos, maxBufferLength: 60, backBufferLength: 90 });
    let recovered = false;
    h.on(Hls.Events.ERROR, (_, e) => {
      if (!e.fatal) return;
      if (e.type === Hls.ErrorTypes.MEDIA_ERROR && !recovered) { recovered = true; h.recoverMediaError(); return; }
      msg(/codec|Codec|bufferAdd/.test(e.details) ? '這個瀏覽器不支援 H.265（HEVC），請改用 Chrome / Edge / Safari' : '播放錯誤：' + e.details);
    });
    // hls.js 重抓到的今天清單段數和手上的不同 → 馬上更新片段（可能是補傳了較早的檔）
    h.on(Hls.Events.LEVEL_UPDATED, (_, e) => { if (e.details.live && e.details.fragments.length !== S.segs.length) refreshToday(); });
    h.loadSource(src);
    h.attachMedia(video);
    S.hls = h;
  } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
    video.src = src; // shortcut: 原生 HLS 不支援 TS 裡的 HEVC，只是最後手段
    video.addEventListener('loadedmetadata', () => { video.currentTime = pos; }, { once: true });
  } else {
    msg('這個瀏覽器無法播放 HLS');
    return;
  }
  video.addEventListener('canplay', () => { if (!seekBusy) S.targetPos = null; }, { once: true });
  if (!paused) video.play().catch(() => {});
  draw();
}

function checkHevc() {
  const MS = window.ManagedMediaSource || window.MediaSource;
  if (MS && !MS.isTypeSupported('video/mp4; codecs="hvc1.1.6.L120.90"')) msg('這個瀏覽器可能不支援 H.265（HEVC），若無法播放請改用 Chrome / Edge / Safari');
}

// 今天的播放清單持續增加：定期更新片段（hls.js 自己會重抓播放清單）
async function refreshToday() {
  const cam = S.cam, date = S.date;
  if (date !== today() || !S.segs.length) return;
  const d = await api(`/api/cameras/${encodeURIComponent(cam)}/day/${date}`).catch(() => null);
  if (!d || S.cam !== cam || S.date !== date) return;
  applySegments(d.segments);
  loadMotion();
}
setInterval(() => {
  if (document.hidden) return;
  if (S.date === today()) refreshToday();
  else if ($('motionInfo').textContent.startsWith('分析中')) loadMotion();
}, 60000);

// 只在尾端新增 → 直接換掉；攝影機補傳了較早的檔 → 後面每段的播放位置都變了，
// 重新載入播放清單，停在同一個真實時間（維持暫停狀態）
function applySegments(segs) {
  if (appendOnly(S.segs, segs)) { S.segs = segs; draw(); return; }
  const r = nowReal(), paused = video.paused;
  S.segs = segs;
  startPlayer(realToPos(r), paused);
}

// 過去的某天播完，接著播下一個有錄影的日期
video.addEventListener('ended', () => {
  const next = S.days.find(d => d > S.date);
  if (next) loadDay(next, 0); // 0 → 從那天第一段開始
});

// ---------- 時間軸 ----------
const STEPS = [10, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800]; // 都整除 86400，刻度對齊午夜
let drag = null, pinch = null;
const ptrs = new Map();
const center = () => drag?.moved ? drag.c : nowReal();

const OV = { y: 8, h: 8, pad: 12, hit: 22 }; // 上方整天概覽條；hit 以上的點擊算在概覽條
const DETAIL = 44; // 詳細時間軸從這個 y 開始
let hover = null; // 滑鼠位置 {x, y}
const ovX = t => OV.pad + (t - S.dayStart) / 86400 * (cv.clientWidth - 2 * OV.pad);
const ovTime = px => S.dayStart + clamp((px - OV.pad) / (cv.clientWidth - 2 * OV.pad), 0, 1) * 86400;

function draw() {
  const dpr = devicePixelRatio || 1, w = cv.clientWidth, h = cv.clientHeight;
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const c = center(), spp = span / w, t0 = c - span / 2, t1 = t0 + span;
  const x = t => (t - t0) / spp;
  const bot = h - 8, dh = bot - DETAIL;

  // 整天概覽條：有錄影的時段、目前可見範圍、播放位置
  ctx.fillStyle = '#262626';
  ctx.fillRect(OV.pad, OV.y, w - 2 * OV.pad, OV.h);
  ctx.fillStyle = '#3f9a63';
  for (const s of S.segs) ctx.fillRect(ovX(s.start), OV.y, Math.max(1, ovX(s.start + s.dur) - ovX(s.start)), OV.h);
  if (S.segs.length) {
    const a = Math.max(OV.pad, ovX(t0)), b = Math.min(w - OV.pad, ovX(t1));
    ctx.fillStyle = 'rgba(255,255,255,.10)';
    ctx.fillRect(a, OV.y - 3, Math.max(2, b - a), OV.h + 6);
    ctx.strokeStyle = '#bdbdbd';
    ctx.lineWidth = 1;
    ctx.strokeRect(Math.round(a) + .5, OV.y - 2.5, Math.max(2, Math.round(b - a) - 1), OV.h + 5);
    ctx.fillStyle = '#e5484d';
    ctx.fillRect(Math.round(ovX(c)) - 1, OV.y - 3, 2, OV.h + 6);
  }

  // 詳細時間軸的底、當天以外的區域
  ctx.fillStyle = '#191919';
  ctx.fillRect(0, DETAIL, w, dh);
  ctx.fillStyle = 'rgba(0,0,0,.45)';
  if (t0 < S.dayStart) ctx.fillRect(0, DETAIL, x(S.dayStart), dh);
  if (t1 > S.dayStart + 86400) ctx.fillRect(x(S.dayStart + 86400), DETAIL, w, dh);

  ctx.fillStyle = '#3f9a63'; // 有錄影的時段
  for (let i = Math.max(0, lastIndex('start', t0)); i < S.segs.length && S.segs[i].start < t1; i++) {
    const s = S.segs[i];
    ctx.fillRect(x(s.start), DETAIL + 6, Math.max(1, s.dur / spp + 0.5), dh - 12);
  }

  ctx.fillStyle = '#e8913a'; // 變動事件：詳細時間軸的下緣、概覽條下方
  for (const e of S.motion) {
    if (e.end >= t0 && e.start <= t1) ctx.fillRect(x(e.start), bot - 12, Math.max(2, (e.end - e.start) / spp), 6);
    ctx.fillRect(ovX(e.start), OV.y + OV.h + 1, Math.max(1, ovX(e.end) - ovX(e.start)), 3);
  }

  if (S.inT !== null) { // 匯出範圍
    const a = x(S.inT), b = x(S.outT ?? S.inT);
    ctx.fillStyle = 'rgba(91,141,239,.30)';
    ctx.fillRect(a, DETAIL, Math.max(2, b - a), dh);
    ctx.fillStyle = '#5b8def';
    ctx.fillRect(a - 1, DETAIL, 2, dh);
    if (S.outT !== null) ctx.fillRect(b - 1, DETAIL, 2, dh);
  }

  // 刻度（對齊 NAS 時區的午夜）
  const step = STEPS.find(s => s / spp >= 80) || 10800;
  const minor = STEPS.slice().reverse().find(s => s < step && step % s === 0 && s / spp >= 8);
  ctx.fillStyle = '#555';
  if (minor) for (let t = S.dayStart + Math.ceil((t0 - S.dayStart) / minor) * minor; t < t1; t += minor) ctx.fillRect(Math.round(x(t)), DETAIL - 4, 1, 4);
  ctx.font = '11px system-ui, sans-serif';
  ctx.textAlign = 'center';
  for (let t = S.dayStart + Math.ceil((t0 - S.dayStart) / step) * step; t < t1; t += step) {
    const px = Math.round(x(t));
    ctx.fillStyle = '#555';
    ctx.fillRect(px, DETAIL - 8, 1, 8);
    ctx.fillStyle = '#9a9a9a';
    const label = hms(t);
    ctx.fillText(step < 60 ? label : label.slice(0, 5), px, DETAIL - 13);
  }

  // 滑鼠所在的時間
  if (hover && !drag) {
    const t = hover.y < OV.hit ? ovTime(hover.x) : timeAtX(hover.x);
    const px = hover.y < OV.hit ? ovX(t) : hover.x;
    ctx.fillStyle = 'rgba(255,255,255,.55)';
    if (hover.y >= OV.hit) ctx.fillRect(Math.round(px), DETAIL, 1, dh);
    const label = hover.y < OV.hit ? hms(t).slice(0, 5) : hms(t), tw = ctx.measureText(label).width + 12;
    const lx = clamp(px - tw / 2, 2, w - tw - 2), ly = hover.y < OV.hit ? OV.y + OV.h + 4 : bot - 20;
    ctx.fillStyle = 'rgba(0,0,0,.85)';
    ctx.fillRect(lx, ly, tw, 17);
    ctx.fillStyle = '#f2f2f2';
    ctx.fillText(label, lx + tw / 2, ly + 12.5);
  }

  // 中央播放位置
  const mx = Math.round(w / 2);
  ctx.fillStyle = '#e5484d';
  ctx.fillRect(mx - 1, DETAIL - 2, 2, dh + 2);
  ctx.beginPath();
  ctx.moveTo(mx - 6, DETAIL - 8); ctx.lineTo(mx + 6, DETAIL - 8); ctx.lineTo(mx, DETAIL - 1);
  ctx.fill();

  $('clock').textContent = S.segs.length ? `${ymd(c)} ${hms(c)}` : '';
}

function setSpan(v) {
  span = clamp(v, 120, 86400);
  localStorage.setItem('nvr_span', span);
  markSpan();
  draw();
}
const markSpan = () => document.querySelectorAll('[data-span]').forEach(b => b.classList.toggle('on', Number(b.dataset.span) === span));
document.querySelectorAll('[data-span]').forEach(b => { b.onclick = () => setSpan(Number(b.dataset.span)); });
markSpan();
const dist = () => { const [a, b] = [...ptrs.values()]; return Math.abs(a - b); };
const timeAtX = px => center() - span / 2 + px * span / cv.clientWidth;
const dataRange = () => [S.segs[0]?.start ?? 0, (S.segs.at(-1)?.start ?? 0) + (S.segs.at(-1)?.dur ?? 0)];

cv.addEventListener('pointerdown', e => {
  cv.setPointerCapture(e.pointerId);
  ptrs.set(e.pointerId, e.clientX);
  if (ptrs.size === 1) drag = { x0: e.clientX, c0: nowReal(), c: nowReal(), moved: false, pinched: false, ov: e.offsetY < OV.hit };
  else if (ptrs.size === 2) { pinch = { d0: Math.max(10, dist()), s0: span }; if (drag) drag.pinched = true; }
});
cv.addEventListener('pointermove', e => {
  if (!ptrs.has(e.pointerId)) { hover = { x: e.offsetX, y: e.offsetY }; if (!raf) draw(); return; }
  ptrs.set(e.pointerId, e.clientX);
  if (pinch && ptrs.size === 2) { setSpan(pinch.s0 * pinch.d0 / Math.max(10, dist())); return; }
  if (!drag || drag.pinched) return;
  if (drag.ov) { // 在概覽條上拖曳：直接對應整天的位置
    const [lo, hi] = dataRange();
    drag.moved = true;
    drag.c = clamp(ovTime(e.offsetX), lo, hi);
    draw();
    return;
  }
  const dx = e.clientX - drag.x0;
  if (Math.abs(dx) > 4) drag.moved = true;
  if (drag.moved) {
    const [lo, hi] = dataRange();
    drag.c = clamp(drag.c0 - dx * span / cv.clientWidth, lo, hi);
    draw();
  }
});
function pointerEnd(e, cancel) {
  if (!ptrs.delete(e.pointerId)) return;
  if (ptrs.size) { pinch = null; return; } // 還有手指在上面
  const d = drag;
  drag = pinch = null;
  if (!d || cancel || d.pinched || !S.segs.length) { draw(); return; }
  if (d.moved) seekReal(d.c);              // 拖曳放開 → 跳到紅線位置
  else seekReal(d.ov ? ovTime(e.offsetX) : timeAtX(e.offsetX)); // 點一下 → 跳到該時間
}
cv.addEventListener('pointerup', e => pointerEnd(e, false));
cv.addEventListener('pointercancel', e => pointerEnd(e, true));
cv.addEventListener('pointerleave', () => { hover = null; if (!raf) draw(); });
cv.addEventListener('wheel', e => { e.preventDefault(); setSpan(span * (e.deltaY > 0 ? 1.25 : 0.8)); }, { passive: false });
new ResizeObserver(draw).observe(cv);

let raf = 0;
const loop = () => { draw(); raf = video.paused ? 0 : requestAnimationFrame(loop); };
video.addEventListener('timeupdate', markEvent);
const setPlayIcon = playing => { $('playIcon').setAttribute('href', playing ? '#i-pause' : '#i-play'); $('play').setAttribute('aria-label', playing ? '暫停' : '播放'); };
video.addEventListener('play', () => { setPlayIcon(true); if (!raf) loop(); });
video.addEventListener('pause', () => { setPlayIcon(false); draw(); });
['seeked', 'timeupdate', 'loadedmetadata'].forEach(ev => video.addEventListener(ev, () => { if (!raf) draw(); }));

// ---------- 控制列 ----------
const togglePlay = () => video.paused ? video.play().catch(() => {}) : video.pause();
function setRate(n) {
  video.playbackRate = n;
  document.querySelectorAll('[data-rate]').forEach(b => b.classList.toggle('on', Number(b.dataset.rate) === n));
}
video.addEventListener('loadedmetadata', () => { video.playbackRate = Number(document.querySelector('[data-rate].on').dataset.rate); });
function toggleFull() {
  if (document.fullscreenElement) return document.exitFullscreen();
  const p = $('player');
  if (p.requestFullscreen) p.requestFullscreen().catch(() => {});
  else if (video.webkitEnterFullscreen) video.webkitEnterFullscreen(); // iPhone
}
$('play').onclick = togglePlay;
$('full').onclick = toggleFull;
$('mute').onclick = () => { video.muted = !video.muted; $('muteIcon').setAttribute('href', video.muted ? '#i-muted' : '#i-sound'); $('mute').setAttribute('aria-label', video.muted ? '開啟聲音' : '靜音'); };
$('latest').onclick = () => { // 最新的錄影：最後一天、最後一段結尾前 1 分鐘
  const last = S.days.at(-1);
  if (last !== S.date) return loadDay(last);
  const s = S.segs.at(-1);
  if (s) seekReal(s.start + s.dur - 60);
};
document.querySelectorAll('[data-skip]').forEach(b => { b.onclick = () => skip(Number(b.dataset.skip)); });
document.querySelectorAll('[data-rate]').forEach(b => { b.onclick = () => setRate(Number(b.dataset.rate)); });

$('prevDay').onclick = () => loadDay(S.days.filter(d => d < S.date).at(-1));
$('nextDay').onclick = () => loadDay(S.days.find(d => d > S.date));

document.addEventListener('keydown', e => {
  if (e.target.matches('input, select, textarea') || e.ctrlKey || e.metaKey || e.altKey || $('login').open || $('motionDlg').open) return;
  const k = e.key;
  if (k === ' ') togglePlay();
  else if (k === 'ArrowLeft') skip(e.shiftKey ? -60 : -10);
  else if (k === 'ArrowRight') skip(e.shiftKey ? 60 : 10);
  else if ('1234'.includes(k) && k.length === 1) setRate([1, 2, 4, 8][k - 1]);
  else if (k === 'f' || k === 'F') toggleFull();
  else if (k === ',') jumpMotion(-1);
  else if (k === '.') jumpMotion(1);
  else return;
  e.preventDefault();
});
document.addEventListener('keyup', e => { if (e.key === ' ' && e.target.tagName === 'BUTTON') e.preventDefault(); }); // 空白鍵不要同時按到有焦點的按鈕

// ---------- 匯出 ----------
function fmtMark(t) {
  if (t === null) return '--:--:--';
  const day = ymd(t);
  return (day === S.date ? '' : day.slice(5).replace('-', '/') + ' ') + hms(t);
}
function updateExport() {
  $('inTime').textContent = fmtMark(S.inT);
  $('outTime').textContent = fmtMark(S.outT);
  const a = $('download');
  let why = '';
  if (S.inT === null || S.outT === null) why = '播到要的位置，按起點、終點';
  else if (S.outT <= S.inT) why = '終點要在起點之後';
  else if (S.outT - S.inT > S.exportMax * 60) why = `單次最多 ${S.exportMax} 分鐘`;
  a.setAttribute('aria-disabled', why ? 'true' : 'false');
  a.title = why;
  $('exportHint').textContent = why || `共 ${Math.round((S.outT - S.inT) / 60 * 10) / 10} 分鐘`;
  if (why) a.removeAttribute('href');
  else {
    a.href = `/api/export?cam=${encodeURIComponent(S.cam)}&start=${S.inT}&end=${S.outT}${tq('&')}`;
    a.setAttribute('download', ''); // 檔名用伺服器給的（攝影機名稱，支援中文）
  }
  draw();
}
$('setIn').onclick = () => { S.inT = Math.floor(nowReal()); updateExport(); };
$('setOut').onclick = () => { S.outT = Math.ceil(nowReal()); updateExport(); };
$('clearRange').onclick = () => { S.inT = S.outT = null; updateExport(); };
$('download').addEventListener('click', () => { msg('匯出中，合併完成後瀏覽器會開始下載（同一時間只能匯出一段）'); setTimeout(() => msg(''), 8000); });

updateExport();
init().catch(e => msg('載入失敗：' + e.message));
