'use strict';
// 回放頁。時間有兩種：real = 真實 unix 秒；pos = 當天播放清單裡的位置（空檔已壓縮，= video.currentTime）。
const video = $('video'), cv = $('timeline'), ctx = cv.getContext('2d');
const S = {
  cam: '', days: [], date: '', segs: [], dayStart: 0,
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
  const saved = localStorage.getItem('nvr_cam');
  $('cam').replaceChildren(...cams.map(c => new Option(c.name, c.id, false, c.id === saved)));
  checkHevc();
  await loadCam($('cam').value);
}

async function loadCam(cam) {
  S.cam = cam;
  localStorage.setItem('nvr_cam', cam);
  const days = await api(`/api/cameras/${encodeURIComponent(cam)}/days`) || [];
  if (S.cam !== cam) return; // 等待期間已切到別台
  S.days = days;
  $('date').min = S.days[0] || '';
  $('date').max = S.days.at(-1) || '';
  await loadDay(S.days.includes(S.date) ? S.date : S.days.at(-1));
}

async function loadDay(date, atReal) {
  if (!date) return;
  const cam = S.cam;
  S.date = date;
  $('date').value = date;
  const i = S.days.indexOf(date);
  $('prevDay').disabled = !S.days.some(d => d < date);
  $('nextDay').disabled = !S.days.some(d => d > date);
  const d = await api(`/api/cameras/${encodeURIComponent(cam)}/day/${date}`);
  if (S.date !== date || S.cam !== cam) return; // 等待期間已切到別天／別台，這次的結果作廢
  if (S.hls) { S.hls.destroy(); S.hls = null; }
  if (!d) { S.segs = []; msg(i < 0 ? '這天沒有錄影' : '讀取失敗'); draw(); return; }
  msg('');
  S.segs = d.segments;
  S.dayStart = dayStart(date); // NAS 時區的 00:00
  const last = S.segs.at(-1);
  const r = atReal ?? (date === today() ? last.start + last.dur - 60 : S.segs[0].start);
  startPlayer(realToPos(r));
}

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
}
setInterval(() => { if (!document.hidden) refreshToday(); }, 60000);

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

function draw() {
  const dpr = devicePixelRatio || 1, w = cv.clientWidth, h = cv.clientHeight;
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const c = center(), spp = span / w, t0 = c - span / 2, t1 = t0 + span;
  const x = t => (t - t0) / spp;
  const top = 20;

  ctx.fillStyle = '#2f7d4f'; // 有錄影的時段
  for (let i = Math.max(0, lastIndex('start', t0)); i < S.segs.length && S.segs[i].start < t1; i++) {
    const s = S.segs[i];
    ctx.fillRect(x(s.start), top, Math.max(1, s.dur / spp + 0.5), h - top - 6);
  }

  if (S.inT !== null) { // 匯出範圍
    const a = x(S.inT), b = x(S.outT ?? S.inT);
    ctx.fillStyle = 'rgba(80,150,255,.35)';
    ctx.fillRect(a, top, Math.max(2, b - a), h - top - 6);
    ctx.fillStyle = '#5a9bff';
    ctx.fillRect(a - 1, top, 2, h - top - 6);
    if (S.outT !== null) ctx.fillRect(b - 1, top, 2, h - top - 6);
  }

  const step = STEPS.find(s => s / spp >= 70) || 10800;
  const minor = STEPS.slice().reverse().find(s => s < step && step % s === 0 && s / spp >= 8);
  ctx.fillStyle = '#888';
  ctx.font = '11px system-ui, sans-serif';
  ctx.textAlign = 'center';
  if (minor) for (let t = S.dayStart + Math.ceil((t0 - S.dayStart) / minor) * minor; t < t1; t += minor) ctx.fillRect(Math.round(x(t)), top, 1, 4);
  for (let t = S.dayStart + Math.ceil((t0 - S.dayStart) / step) * step; t < t1; t += step) {
    const px = Math.round(x(t));
    ctx.fillRect(px, top - 4, 1, 12);
    const label = hms(t);
    ctx.fillText(step < 60 ? label : label.slice(0, 5), px, 12);
  }

  ctx.fillStyle = '#e33'; // 中央紅線
  ctx.fillRect(Math.round(w / 2) - 1, 0, 2, h);

  $('clock').textContent = S.segs.length ? `${ymd(c)} ${hms(c)}` : '';
}

function setSpan(v) {
  span = clamp(v, 120, 86400);
  localStorage.setItem('nvr_span', span);
  draw();
}
const dist = () => { const [a, b] = [...ptrs.values()]; return Math.abs(a - b); };
const timeAtX = px => center() - span / 2 + px * span / cv.clientWidth;
const dataRange = () => [S.segs[0]?.start ?? 0, (S.segs.at(-1)?.start ?? 0) + (S.segs.at(-1)?.dur ?? 0)];

cv.addEventListener('pointerdown', e => {
  cv.setPointerCapture(e.pointerId);
  ptrs.set(e.pointerId, e.clientX);
  if (ptrs.size === 1) drag = { x0: e.clientX, c0: nowReal(), c: nowReal(), moved: false, pinched: false };
  else if (ptrs.size === 2) { pinch = { d0: Math.max(10, dist()), s0: span }; if (drag) drag.pinched = true; }
});
cv.addEventListener('pointermove', e => {
  if (!ptrs.has(e.pointerId)) return;
  ptrs.set(e.pointerId, e.clientX);
  if (pinch && ptrs.size === 2) { setSpan(pinch.s0 * pinch.d0 / Math.max(10, dist())); return; }
  if (!drag || drag.pinched) return;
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
  else seekReal(timeAtX(e.offsetX));       // 點一下 → 跳到該時間
}
cv.addEventListener('pointerup', e => pointerEnd(e, false));
cv.addEventListener('pointercancel', e => pointerEnd(e, true));
cv.addEventListener('wheel', e => { e.preventDefault(); setSpan(span * (e.deltaY > 0 ? 1.25 : 0.8)); }, { passive: false });
new ResizeObserver(draw).observe(cv);

let raf = 0;
const loop = () => { draw(); raf = video.paused ? 0 : requestAnimationFrame(loop); };
video.addEventListener('play', () => { $('play').textContent = '❚❚'; if (!raf) loop(); });
video.addEventListener('pause', () => { $('play').textContent = '▶'; draw(); });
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
$('mute').onclick = () => { video.muted = !video.muted; $('mute').textContent = video.muted ? '🔇' : '🔊'; };
document.querySelectorAll('[data-skip]').forEach(b => { b.onclick = () => skip(Number(b.dataset.skip)); });
document.querySelectorAll('[data-rate]').forEach(b => { b.onclick = () => setRate(Number(b.dataset.rate)); });

$('cam').onchange = e => loadCam(e.target.value);
$('date').onchange = e => e.target.value && loadDay(e.target.value);
$('prevDay').onclick = () => loadDay(S.days.filter(d => d < S.date).at(-1));
$('nextDay').onclick = () => loadDay(S.days.find(d => d > S.date));

document.addEventListener('keydown', e => {
  if (e.target.matches('input, select, textarea') || e.ctrlKey || e.metaKey || e.altKey || $('login').open) return;
  const k = e.key;
  if (k === ' ') togglePlay();
  else if (k === 'ArrowLeft') skip(e.shiftKey ? -60 : -10);
  else if (k === 'ArrowRight') skip(e.shiftKey ? 60 : 10);
  else if ('1234'.includes(k) && k.length === 1) setRate([1, 2, 4, 8][k - 1]);
  else if (k === 'f' || k === 'F') toggleFull();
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
  if (S.inT === null || S.outT === null) why = '請先設定起點和終點';
  else if (S.outT <= S.inT) why = '終點要在起點之後';
  else if (S.outT - S.inT > S.exportMax * 60) why = `單次最多 ${S.exportMax} 分鐘`;
  a.setAttribute('aria-disabled', why ? 'true' : 'false');
  a.title = why;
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
