'use strict';
// 回放頁。時間有兩種：real = 真實 unix 秒；pos = 當天播放清單裡的位置（空檔已壓縮，= video.currentTime）。
const video = $('video'), cv = $('timeline'), ctx = cv.getContext('2d');
const S = {
  cam: '', cams: [], days: [], date: '', segs: [], dayStart: 0, calMonth: '', motion: [],
  hls: null, exportMax: 180, inT: null, outT: null,
  near: {}, // 前一個／下一個有錄影的日子的 {date, segs, motion}，只給時間軸畫圖與跨日跳轉用，不載入播放清單
  loading: false, // 換日中（播放清單還沒換好），先不接受跳轉
  targetPos: null, // 快轉中（還沒 seeked）的目標，畫面先顯示它
};
let span = clamp(Number(localStorage.getItem('nvr_span')) || 3600, 120, 86400); // 時間軸可見範圍（秒）

function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }
function msg(text) { $('msg').hidden = !text; $('msg').textContent = text || ''; }

// ---------- real ↔ pos ----------
function lastIndex(key, v, segs = S.segs) { // 最後一個 segs[i][key] <= v 的 i，沒有則 -1
  let lo = 0, hi = segs.length - 1, ans = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (segs[m][key] <= v) { ans = m; lo = m + 1; } else hi = m - 1; }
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
function posToReal(p, segs = S.segs) {
  const i = Math.max(0, lastIndex('off', p, segs)), s = segs[i];
  return s ? s.start + clamp(p - s.off, 0, s.dur) : 0;
}
const curPos = () => S.targetPos ?? video.currentTime;
const nowReal = () => posToReal(curPos());
const dayLen = (segs = S.segs) => { const s = segs.at(-1); return s ? s.off + s.dur : 0; };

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
// 以播放位置計算，空檔不算時間；超出當天就接到前一個／下一個有錄影的日子，超出的秒數照算
function skip(sec) {
  if (S.loading) return;
  const p = curPos() + sec, len = dayLen();
  const n = p < 0 ? S.near.prev : p > len - 0.5 ? S.near.next : null;
  if (!n?.segs.length) return seekPos(p);
  loadDay(n.date, p < 0 ? posToReal(Math.max(0, dayLen(n.segs) + p), n.segs) : posToReal(p - len, n.segs));
}
// 跳到真實時間 r（時間軸放開、點一下）：落在當天以外就換到前一個／下一個有錄影的日子，中間沒錄影的日子跳過。
// 往後：從 r 開始（r 在那天之前就從 00:00 起，沒錄影則第一段）；往前：到 r（r 在那天之後就到 23:59:59，沒錄影則最後一段結尾）
function goReal(r) {
  if (S.loading) return;
  const end = S.dayStart + 86400;
  if (r >= S.dayStart && r < end) return seekReal(r);
  const d = r >= end ? S.days.find(x => x > S.date) : S.days.filter(x => x < S.date).at(-1);
  if (!d) return r < S.dayStart ? seekReal(S.dayStart) : seekReal(end - 1, true);
  const ds = dayStart(d);
  if (r >= end) loadDay(d, Math.max(r, ds));
  else loadDay(d, Math.min(r, ds + 86399), true);
}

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
  const name = S.cams.find(c => c.id === S.cam)?.name || '';
  $('camBtn').title = $('camBtn').ariaLabel = `攝影機：${name}`;
  const stale = S.cams.filter(c => !c.lastWrite || now - c.lastWrite > STALE).length;
  $('statusDot').classList.toggle('warn', stale > 0);
  $('statusLink').title = $('statusLink').ariaLabel = $('statusDot').title = stale ? `狀態：${stale} 台攝影機超過 30 分鐘沒有寫入` : '狀態：攝影機都有在寫入';
}
async function refreshCams() {
  if (document.hidden) return;
  const cams = await api('/api/cameras').catch(() => null);
  if (cams && cams.length) { S.cams = cams; renderCams(); }
}
$('camList').onclick = e => { const b = e.target.closest('[data-cam]'); if (b && b.dataset.cam !== S.cam) loadCam(b.dataset.cam); $('camPop').hidePopover(); };

// ---------- 側欄：月曆（有錄影的日期才能點） ----------
// 12/8 (二)：工具列與時間軸的日期（全形括號自帶半格空白，用半形）
function dateText(date) {
  const [y, m, d] = date.split('-').map(Number);
  return `${m}/${d} (${'日一二三四五六'[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]})`;
}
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
  if (S.date) $('dateLabel').textContent = dateText(S.date);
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
$('cal').onclick = e => { const b = e.target.closest('[data-date]'); if (b && !b.disabled) { loadDay(b.dataset.date); $('datePop').hidePopover(); } };

async function loadCam(cam) {
  S.cam = cam;
  localStorage.setItem('nvr_cam', cam);
  renderCams();
  const days = await api(`/api/cameras/${encodeURIComponent(cam)}/days`) || [];
  if (S.cam !== cam) return; // 等待期間已切到別台
  S.days = days;
  await loadDay(S.days.includes(S.date) ? S.date : S.days.at(-1));
}

async function loadDay(date, atReal, back = false) {
  if (!date) return;
  const cam = S.cam;
  S.date = date;
  S.loading = true;
  S.near = {};
  seekNext = null;
  S.calMonth = date.slice(0, 7);
  renderCal();
  const i = S.days.indexOf(date);
  $('prevDay').disabled = !S.days.some(d => d < date);
  $('nextDay').disabled = !S.days.some(d => d > date);
  const d = await api(`/api/cameras/${encodeURIComponent(cam)}/day/${date}`);
  if (S.date !== date || S.cam !== cam) return; // 等待期間已切到別天／別台，這次的結果作廢
  if (S.hls) { S.hls.destroy(); S.hls = null; }
  S.motionData = null;
  renderEvents(null);
  S.loading = false;
  if (!d) { S.segs = []; msg(i < 0 ? '這天沒有錄影' : '這天的錄影讀取失敗，請重新整理頁面'); draw(); return; }
  msg('');
  S.segs = d.segments;
  S.dayStart = dayStart(date); // NAS 時區的 00:00
  const last = S.segs.at(-1);
  // 今天或最後一個有錄影的日期：從最新的錄影開始（結尾前 60 秒）；其他日期從第一段開始
  const r = atReal ?? (date === today() || date === S.days.at(-1) ? last.start + last.dur - 60 : S.segs[0].start);
  startPlayer(realToPos(r, back));
  updateExport(); // 起點／終點不在這天時要顯示日期
  loadMotion();
  loadNear();
}
// 預先抓前一個／下一個有錄影的日子的片段與變動事件（只給時間軸用）
async function loadNear() {
  const cam = S.cam, date = S.date;
  const get = async d => {
    if (!d) return null;
    const base = `/api/cameras/${encodeURIComponent(cam)}`;
    const [day, m] = await Promise.all([api(`${base}/day/${d}`).catch(() => null), api(`${base}/motion/${d}`).catch(() => null)]);
    return day?.segments.length ? { date: d, segs: day.segments, motion: m?.events || [] } : null;
  };
  const [prev, next] = await Promise.all([get(S.days.filter(d => d < date).at(-1)), get(S.days.find(d => d > date))]);
  if (S.cam !== cam || S.date !== date) return;
  S.near = { prev, next };
  draw();
}

// ---------- 變動事件 ----------
async function loadMotion() {
  const cam = S.cam, date = S.date;
  const m = await api(`/api/cameras/${encodeURIComponent(cam)}/motion/${date}`).catch(() => null);
  if (!m || S.cam !== cam || S.date !== date) return;
  S.motionData = m;
  renderEvents(m);
  draw();
}
const thumbUrl = (t, w) => `/api/thumb/${encodeURIComponent(S.cam)}/${Math.round(t)}.jpg?w=${w}${tq('&')}`;
// 微小變動：只有一張關鍵幀（前後各延伸 3 秒，共 6 秒）且最多只動到 1～2 格，多半是睡覺的貓翻身或夜視雜訊
const tiny = e => e.end - e.start <= 6.01 && e.cells <= 2;
$('hideTiny').checked = localStorage.getItem('nvr_hide_tiny') !== '0';
$('hideTiny').onchange = () => {
  localStorage.setItem('nvr_hide_tiny', $('hideTiny').checked ? '1' : '0');
  if (S.motionData) { renderEvents(S.motionData); draw(); }
};
const shown = list => $('hideTiny').checked ? list.filter(e => !tiny(e)) : list;
function renderEvents(m) {
  const all = m?.events || [];
  S.motion = shown(all);
  const hidden = all.length - S.motion.length;
  $('motionCount').textContent = !m ? '' : S.motion.length > 99 ? '99+' : S.motion.length;
  $('eventsBtn').title = $('eventsBtn').ariaLabel = m ? `變動事件（${S.motion.length} 個）` : '變動事件';
  $('motionInfo').textContent = !m ? '' : !m.enabled ? '變動偵測已關閉（可在 .env 開啟）'
    : m.analyzed < m.total ? `分析中：${m.analyzed} / ${m.total} 段` : S.motion.length ? (hidden ? `已隱藏 ${hidden} 個微小變動` : '')
    : hidden ? `只有 ${hidden} 個微小變動（已隱藏）` : '這天沒有偵測到變動';
  let hour = '';
  $('events').innerHTML = S.motion.map((e, i) => (hms(e.start).slice(0, 2) !== hour ? `<li class="hr">${hour = hms(e.start).slice(0, 2)}:00</li>` : '') + `<li><button data-ev="${i}">
      <img loading="lazy" src="${thumbUrl(e.peak, 160)}" alt="">
      <span><span class="t">${hms(e.start)}</span><br><span class="d">${fmtDur(e.end - e.start)}</span></span>
    </button></li>`).join('');
  curEvent = -1;
}
// 打開變動面板時，捲到目前播放時間附近的事件
$('eventsPop').addEventListener('toggle', e => {
  if (e.newState !== 'open') return;
  $('eventsPop').style.setProperty('--head', $('eventsPop').querySelector('.sticky').offsetHeight + 'px');
  const r = nowReal(), i = Math.max(0, S.motion.findLastIndex(ev => ev.start <= r));
  $('events').querySelector(`[data-ev="${i}"]`)?.scrollIntoView({ block: 'center' });
});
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
  if (e) return seekReal(e.start);
  // 當天沒有了：往前一個／下一個有錄影的日子找
  const n = dir > 0 ? S.near.next : S.near.prev, list = n ? shown(n.motion) : [], f = dir > 0 ? list[0] : list.at(-1);
  if (f && !S.loading) return loadDay(n.date, f.start);
  msg(dir > 0 ? '後面沒有變動了' : '前面沒有變動了'); setTimeout(() => msg(''), 1500);
}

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
  try { await api(`/api/cameras/${encodeURIComponent(S.cam)}/motion-settings`, { method: 'PUT', body: JSON.stringify({ sensitivity: Number($('mdSens').value), mask }) }); }
  catch { msg('設定沒有存成功，請再試一次'); setTimeout(() => msg(''), 5000); return; }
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
      console.warn('hls', e.type, e.details);
      msg(/codec|Codec|bufferAdd/.test(e.details) ? '這個瀏覽器不支援 H.265（HEVC），請改用 Chrome / Edge / Safari' : '這段錄影播放失敗，請重新整理頁面；一直發生的話到狀態頁看 NAS 是否正常');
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
    msg('這個瀏覽器不能播放錄影，請改用 Chrome / Edge / Safari');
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
  else atLatest();
});
// 播到最後一段的結尾（今天的清單沒有 ENDLIST，不會觸發 ended，只會停在 waiting）：提示而不是默默停住
const LATEST = '已播到最新的錄影';
function atLatest() {
  const last = S.segs.at(-1);
  if (last && S.date === S.days.at(-1) && nowReal() >= last.start + last.dur - 2) msg(S.date === today() ? `${LATEST}，新的錄影寫入後會接著播` : LATEST);
}
video.addEventListener('waiting', atLatest);
['playing', 'seeking'].forEach(ev => video.addEventListener(ev, () => { if ($('msg').textContent.startsWith(LATEST)) msg(''); }));

// ---------- 時間軸 ----------
const STEPS = [10, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800]; // 都整除 86400，刻度對齊午夜
let drag = null, pinch = null;
const ptrs = new Map();
const center = () => drag?.moved ? drag.c : nowReal();
const fullDay = () => span >= 86400; // 24 時：固定顯示選取那天 00:00～24:00，紅線跟著播放位置移動
const viewStart = () => fullDay() ? S.dayStart : center() - span / 2;

let hover = null; // 滑鼠位置 {x, y}
const REM = () => parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;

function draw() {
  const dpr = devicePixelRatio || 1, w = cv.clientWidth, h = cv.clientHeight, R = REM();
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const c = center(), spp = span / w, t0 = viewStart(), t1 = t0 + span;
  const x = t => (t - t0) / spp;
  const PH = 1.5 * R, TY = 1.75 * R, TH = 4.5 * R; // 上方時間標籤、時間軌（約 72px）；下方刻度文字，畫布共 7.5rem
  const mono = '"SF Mono", ui-monospace, Consolas, monospace';

  // 時間軌：底、有錄影的時段（相鄰的片段合成一塊）。前一個／下一個有錄影的日子也畫，時間軸跨日連續
  const days = [S.near.prev, { segs: S.segs, motion: S.motion }, S.near.next].filter(Boolean);
  ctx.fillStyle = '#1a1a1d';
  ctx.beginPath(); ctx.roundRect(0, TY, w, TH, 0.5 * R); ctx.fill();
  ctx.save();
  ctx.beginPath(); ctx.roundRect(0, TY, w, TH, 0.5 * R); ctx.clip();
  ctx.fillStyle = '#686872'; // 有錄影：和底色 #1a1a1d 對比約 3:1，空檔一眼分得出來
  const gap = Math.max(3, 4 * spp);
  for (const { segs } of days) {
    for (let i = Math.max(0, lastIndex('start', t0, segs)); i < segs.length && segs[i].start < t1;) {
      const a = segs[i].start;
      let b = a + segs[i].dur;
      while (++i < segs.length && segs[i].start - b <= gap) b = Math.max(b, segs[i].start + segs[i].dur);
      ctx.beginPath(); ctx.roundRect(x(a), TY, Math.max(2, (b - a) / spp), TH, Math.min(0.375 * R, (b - a) / spp / 2)); ctx.fill();
    }
  }

  ctx.fillStyle = '#e2701f'; // 變動事件：寬度＝持續時間（當天的 S.motion 已依開關篩選，其他天在這裡篩）
  for (const d of days) for (const e of d.motion === S.motion ? d.motion : shown(d.motion)) {
    if (e.end < t0 || e.start > t1) continue;
    const ew = Math.max(3, (e.end - e.start) / spp);
    ctx.beginPath(); ctx.roundRect(x(e.start), TY, ew, TH, Math.min(0.25 * R, ew / 2)); ctx.fill();
  }

  if (S.inT !== null) { // 匯出範圍
    const a = x(S.inT), b = x(S.outT ?? S.inT);
    ctx.fillStyle = 'rgba(91,141,239,.30)';
    ctx.fillRect(a, TY, Math.max(2, b - a), TH);
  }
  if (hover && !drag) { ctx.fillStyle = 'rgba(255,255,255,.5)'; ctx.fillRect(Math.round(hover.x), TY, 1, TH); }
  ctx.restore();

  // 刻度文字在時間軌下方（對齊 NAS 時區的午夜），兩端的字不超出畫布
  const step = STEPS.find(s => s / spp >= 9 * R) || 10800;
  ctx.font = `${0.8125 * R}px ${mono}`;
  ctx.fillStyle = '#8b8b93';
  ctx.textBaseline = 'alphabetic';
  for (let t = S.dayStart + Math.ceil((t0 - S.dayStart) / step) * step; t <= t1; t += step) {
    const label = step < 60 ? hms(t) : hms(t).slice(0, 5), tw = ctx.measureText(label).width;
    ctx.textAlign = 'left';
    ctx.fillText(label, clamp(x(t) - tw / 2, 2, w - tw - 2), TY + TH + 1.125 * R);
  }

  // 午夜：細的分隔線貫穿時間軌，線的右上方標那天的日期；左上角固定顯示可見範圍起點的日期，
  // 被下一條午夜線的日期擠到時往左推出去（像黏住的標題）
  ctx.font = `${0.8125 * R}px "Segoe UI", "Noto Sans TC", "Microsoft JhengHei UI", "Microsoft JhengHei", sans-serif`;
  ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
  const pad = 0.375 * R, firstMid = S.dayStart + Math.floor((t0 - S.dayStart) / 86400 + 1) * 86400; // t0 之後的第一個午夜（NAS 用沒有日光節約的時區）
  for (let m = firstMid; m < t1; m += 86400) {
    ctx.fillStyle = 'rgba(255,255,255,.35)';
    ctx.fillRect(Math.round(x(m)), 0.25 * R, 1, TY + TH - 0.25 * R);
    ctx.fillStyle = '#8b8b93';
    ctx.fillText(dateText(ymd(m)), x(m) + pad, PH / 2);
  }
  if (S.segs.length) {
    const label = dateText(ymd(t0)), tw = ctx.measureText(label).width;
    ctx.fillStyle = '#8b8b93';
    ctx.fillText(label, firstMid < t1 ? Math.min(0, x(firstMid) - tw - 2 * pad) : 0, PH / 2);
  }

  // 中央播放位置：紅線＋上方紅色時間標籤；滑鼠所在的時間用深色標籤
  const pill = (px, label, bg) => {
    ctx.font = `700 ${0.875 * R}px ${mono}`;
    const tw = ctx.measureText(label).width + 0.75 * R, lx = clamp(px - tw / 2, 0, w - tw);
    ctx.fillStyle = bg;
    ctx.beginPath(); ctx.roundRect(lx, 0, tw, PH, 0.3125 * R); ctx.fill();
    ctx.fillStyle = '#fff'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(label, lx + tw / 2, PH / 2 + 1);
  };
  const mx = Math.round(x(c));
  if (hover && !drag && Math.abs(hover.x - mx) > 4.5 * R) pill(hover.x, hms(timeAtX(hover.x)), 'rgba(48,48,54,.95)');
  if (S.segs.length) {
    ctx.fillStyle = '#e0322f';
    ctx.fillRect(mx - 1, PH, 2, TY + TH - PH);
    pill(mx, hms(c), '#e0322f');
  }
  // 匯出起點／終點畫成朝內的藍色括號，畫在紅線之後，設在播放位置時也看得到
  if (S.inT !== null) {
    const bracket = (px, dir) => {
      const arm = 0.625 * R;
      ctx.fillStyle = '#5b8def';
      ctx.fillRect(px - 1.5, TY, 3, TH);
      ctx.fillRect(dir > 0 ? px - 1.5 : px - arm, TY, arm + 1.5, 3);
      ctx.fillRect(dir > 0 ? px - 1.5 : px - arm, TY + TH - 3, arm + 1.5, 3);
    };
    bracket(x(S.inT), 1);
    if (S.outT !== null) bracket(x(S.outT), -1);
  }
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
const timeAtX = px => viewStart() + px * span / cv.clientWidth;
// 拖曳範圍：前一個有錄影的日子的開頭～下一個有錄影的日子的結尾（24 時只在當天裡拖紅線）
const dataRange = () => {
  const a = (!fullDay() && S.near.prev?.segs) || S.segs, b = (!fullDay() && S.near.next?.segs) || S.segs;
  return [a[0]?.start ?? 0, (b.at(-1)?.start ?? 0) + (b.at(-1)?.dur ?? 0)];
};

cv.addEventListener('pointerdown', e => {
  cv.setPointerCapture(e.pointerId);
  ptrs.set(e.pointerId, e.clientX);
  if (ptrs.size === 1) drag = { x0: e.clientX, c0: nowReal(), c: nowReal(), moved: false, pinched: false };
  else if (ptrs.size === 2) { pinch = { d0: Math.max(10, dist()), s0: span }; if (drag) drag.pinched = true; }
});
cv.addEventListener('pointermove', e => {
  if (!ptrs.has(e.pointerId)) { hover = { x: e.offsetX, y: e.offsetY }; if (!raf) draw(); return; }
  ptrs.set(e.pointerId, e.clientX);
  if (pinch && ptrs.size === 2) { setSpan(pinch.s0 * pinch.d0 / Math.max(10, dist())); return; }
  if (!drag || drag.pinched) return;
  const dx = e.clientX - drag.x0;
  if (Math.abs(dx) > 4) drag.moved = true;
  if (drag.moved) {
    const [lo, hi] = dataRange();
    drag.c = clamp(drag.c0 + (fullDay() ? 1 : -1) * dx * span / cv.clientWidth, lo, hi); // 24 時是拖紅線，其他是拖時間軸
    draw();
  }
});
function pointerEnd(e, cancel) {
  if (!ptrs.delete(e.pointerId)) return;
  if (ptrs.size) { pinch = null; return; } // 還有手指在上面
  const d = drag;
  drag = pinch = null;
  if (!d || cancel || d.pinched || !S.segs.length) { draw(); return; }
  if (d.moved) goReal(d.c);              // 拖曳放開 → 跳到紅線位置（超過午夜才換日）
  else goReal(timeAtX(e.offsetX)); // 點一下 → 跳到該時間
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
$('mute').onclick = () => { video.muted = !video.muted; $('muteIcon').setAttribute('href', video.muted ? '#i-muted' : '#i-sound'); $('mute').title = $('mute').ariaLabel = video.muted ? '開啟聲音' : '靜音'; };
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
  else if (k === 'ArrowLeft') skip(e.shiftKey ? -30 : -10);
  else if (k === 'ArrowRight') skip(e.shiftKey ? 30 : 10);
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
  return (day === S.date ? '' : day.slice(5).split('-').map(Number).join('/') + ' ') + hms(t); // 12/1 23:59:30，不補零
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
// 先用 HEAD 等伺服器合併完（結果會暫存 10 分鐘），成功才真的下載；失敗就說原因
$('download').addEventListener('click', async e => {
  e.preventDefault();
  const a = $('download');
  if (a.getAttribute('aria-disabled') === 'true' || a.dataset.busy) return;
  const url = a.href;
  a.dataset.busy = '1';
  msg('匯出中：正在合併片段，完成後會自動開始下載');
  const r = await fetch(url, { method: 'HEAD' }).catch(() => null);
  delete a.dataset.busy;
  if (r?.ok) { msg(''); location.href = url; return; }
  const why = !r ? '連不到 NAS，請確認網路連線' : { 400: '範圍不正確（終點要在起點之後，且不能超過單次上限）', 404: '這段時間沒有錄影', 429: '已經有另一段在匯出，請等它完成再試' }[r.status] || '伺服器合併失敗，請稍後再試；一直失敗的話到狀態頁看 NAS 是否正常';
  msg('匯出失敗：' + why);
  setTimeout(() => msg(''), 8000);
});

updateExport();
init().catch(e => { console.warn(e); msg('連不到 NAS，請確認網路連線後重新整理頁面'); });
