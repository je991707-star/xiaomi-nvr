'use strict';
// 狀態頁：攝影機最後寫入、佔用空間、索引、Samba 連線。每 30 秒更新。
const fmtTime = t => t ? `${ymd(t)} ${hms(t)}` : '—';

function showIndex(h) {
  $('kSegs').textContent = (h.segments ?? 0).toLocaleString();
  $('index').textContent = h.lastScan ? hms(h.lastScan) : '—';
}

async function refresh() {
  const [h, cams, smb, mo] = await Promise.all([health(), api('/api/cameras'), api('/api/smb/status'), api('/api/motion/status').catch(() => null)]);
  showIndex(h);
  const list = cams || [], now = Date.now() / 1000;
  const stale = c => !c.lastWrite || now - c.lastWrite > STALE;
  const smbBad = smb && smb.enabled && !(smb.smbd && smb.nmbd);

  // 標題直接說結論
  const bad = list.filter(stale);
  const problems = [
    !list.length && '還沒有錄影',
    bad.length && (list.length === 1 ? `攝影機已經 ${ago(bad[0].lastWrite).replace('前', '')}沒有寫入` : `${bad.length} 台攝影機超過 30 分鐘沒有寫入`),
    smbBad && 'Samba 沒有在執行',
  ].filter(Boolean);
  $('summary').textContent = problems.join('，') || '一切正常';
  $('summary').className = problems.length ? 'warn' : '';

  $('kCams').textContent = list.length;
  $('kMotion').textContent = !mo ? '—' : !mo.enabled ? '關閉' : mo.queued ? `還有 ${mo.queued.toLocaleString()} 段` : '完成';
  $('kMotion').title = mo?.enabled ? `已分析 ${mo.analyzed.toLocaleString()} 段，${mo.workers} 個 worker` : '';
  $('kSize').textContent = size(list.reduce((n, c) => n + c.bytes, 0));
  const days = list.flatMap(c => [c.firstDay, c.lastDay]).filter(Boolean).sort();
  $('kRange').textContent = days.length ? `${days[0].slice(5)} ～ ${days.at(-1).slice(5)}` : '—';

  $('cams').innerHTML = list.map(c => `<tr>
      <td>${esc(c.name)}${c.name !== c.id ? ` <span class="dim">${esc(c.id)}</span>` : ''}</td>
      <td class="${stale(c) ? 'warn' : ''}">${c.lastWrite ? `${ago(c.lastWrite)} <span class="dim">${fmtTime(c.lastWrite)}</span>` : '從未'}</td>
      <td class="num">${c.segments.toLocaleString()}</td>
      <td class="num">${size(c.bytes)}</td>
      <td>${esc(c.firstDay || '—')} ～ ${esc(c.lastDay || '—')}</td>
    </tr>`).join('') || '<tr><td colspan="5" class="dim">還沒有錄影（第一次啟動要等索引掃描完成）</td></tr>';

  const st = (ok, name) => `<span class="${ok ? 'good' : 'bad'}">${name} ${ok ? '執行中' : '沒有執行'}</span>`;
  $('smb').innerHTML = !smb ? '讀取失敗'
    : !smb.enabled ? '已停用（SMB_ENABLED=false）'
    : `分享 <code>${esc(smb.share)}</code>，${st(smb.smbd, 'smbd')}，${st(smb.nmbd, 'nmbd')}`;
  const sessions = Object.values(smb?.status?.sessions || {});
  $('sessions').innerHTML = sessions.map(s => `<tr>
      <td>${esc(s.remote_machine)}</td>
      <td>${esc(s.username)}</td>
      <td>${esc(s.session_dialect)}</td>
      <td>${fmtTime(Date.parse(s.creation_time) / 1000)}</td>
    </tr>`).join('') || '<tr><td colspan="4" class="dim">目前沒有連線（攝影機只在上傳時才會連線）</td></tr>';

  showAccess(smb);
  $('updated').textContent = `${hms(now)} 更新，每 30 秒自動更新`;
}

// docker bridge 的 IP 在 172.16.0.0/12，其餘視為 macvlan 的區網 IP
const isBridge = ip => { const [a, b] = ip.split('.').map(Number); return a === 172 && b >= 16 && b <= 31; };
function showAccess(smb) {
  const port = (smb?.listen || ':8080').split(':').pop();
  const lan = (smb?.addrs || []).map(c => c.split('/')[0]).filter(ip => !isBridge(ip));
  $('access').innerHTML = [
    ...lan.map(ip => `<li>區網：<a href="http://${ip}:${port}/">http://${ip}:${port}</a>（容器的 macvlan IP）</li>`),
    ...(lan.length ? [] : ['<li class="warn">這個容器沒有區網（macvlan）IP，區網裝置沒辦法直接連進來。</li>']),
    '<li>外出（Tailscale）：主機執行 <code>tailscale serve --bg http://127.0.0.1:8090</code> 後，用 <code>https://&lt;主機名稱&gt;.&lt;tailnet&gt;.ts.net/</code> 開啟。這條路徑也是 HTTPS，Android 可以裝成 App。</li>',
    '<li class="dim">不要用「主機 IP:8090」：這個 port 只綁主機本機。區網裝置經主機轉進來時，容器的回覆會直接從 macvlan 送出（非對稱路由），連線會失敗。</li>',
  ].join('');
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
