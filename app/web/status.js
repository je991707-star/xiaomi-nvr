'use strict';
// 狀態頁：攝影機最後寫入、佔用空間、索引、Samba 連線。每 30 秒更新。
const STALE = 30 * 60; // 超過 30 分鐘沒寫入就警告（攝影機約每幾分鐘批次上傳一次）

const esc = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const fmtTime = t => t ? `${ymd(new Date(t * 1000))} ${hms(t)}` : '—';
function ago(t) {
  const s = Math.max(0, Date.now() / 1000 - t);
  if (s < 60) return `${Math.floor(s)} 秒前`;
  if (s < 3600) return `${Math.floor(s / 60)} 分鐘前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小時前`;
  return `${Math.floor(s / 86400)} 天前`;
}
function size(b) {
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  return `${b.toFixed(i > 2 ? 1 : 0)} ${u[i]}`;
}

function showIndex(h) {
  $('index').textContent = `共 ${h.segments ?? 0} 段，上次掃描 ${fmtTime(h.lastScan)}`;
}

async function refresh() {
  const [h, cams, smb] = await Promise.all([health(), api('/api/cameras'), api('/api/smb/status')]);
  showIndex(h);

  const now = Date.now() / 1000;
  $('cams').innerHTML = (cams || []).map(c => {
    const stale = !c.lastWrite || now - c.lastWrite > STALE;
    return `<tr>
      <td>${esc(c.name)}${c.name !== c.id ? `<br><span class="dim">${esc(c.id)}</span>` : ''}</td>
      <td class="${stale ? 'warn' : 'good'}">${stale ? '⚠ ' : ''}${c.lastWrite ? ago(c.lastWrite) : '從未'}<br><span class="dim">${fmtTime(c.lastWrite)}</span></td>
      <td>${c.segments}</td>
      <td>${size(c.bytes)}</td>
      <td>${esc(c.firstDay || '—')} ～ ${esc(c.lastDay || '—')}</td>
    </tr>`;
  }).join('') || '<tr><td colspan="5">還沒有錄影（第一次啟動要等索引掃描完成）</td></tr>';

  const st = (ok, name) => `<span class="${ok ? 'good' : 'warn'}">${name} ${ok ? '執行中' : '未執行'}</span>`;
  $('smb').innerHTML = !smb ? '讀取失敗'
    : !smb.enabled ? '已停用（SMB_ENABLED=false）'
    : `分享 <code>${esc(smb.share)}</code>　${st(smb.smbd, 'smbd')}　${st(smb.nmbd, 'nmbd')}`;
  const sessions = Object.values(smb?.status?.sessions || {});
  $('sessions').innerHTML = sessions.map(s => `<tr>
      <td>${esc(s.remote_machine)}</td>
      <td>${esc(s.username)}</td>
      <td>${esc(s.session_dialect)}</td>
      <td>${fmtTime(Date.parse(s.creation_time) / 1000)}</td>
    </tr>`).join('') || '<tr><td colspan="4" class="dim">目前沒有連線（攝影機只在上傳時才會連線）</td></tr>';

  $('updated').textContent = `更新於 ${hms(now)}，每 30 秒自動更新`;
}

$('rescan').onclick = async () => {
  const b = $('rescan');
  b.disabled = true;
  b.textContent = '掃描中…';
  try { showIndex(await api('/api/rescan', { method: 'POST' })); await refresh(); }
  catch (e) { alert('掃描失敗：' + e.message); }
  b.disabled = false;
  b.textContent = '重新掃描';
};

const tick = () => refresh().catch(e => { $('updated').textContent = '讀取失敗：' + e.message; });
tick();
setInterval(() => { if (!document.hidden) tick(); }, 30000);
