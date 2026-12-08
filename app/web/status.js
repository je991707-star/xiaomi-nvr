'use strict';
// 狀態頁：攝影機最後寫入、佔用空間、索引、Samba 連線。每 30 秒更新。
const fmtTime = t => t ? `${ymd(t)} ${hms(t)}` : '—';

function showIndex(h) {
  $('kSegs').textContent = (h.segments ?? 0).toLocaleString();
  $('index').textContent = `上次掃描 ${h.lastScan ? hms(h.lastScan) : '—'}`;
}

async function refresh() {
  const [h, cams, smb] = await Promise.all([health(), api('/api/cameras'), api('/api/smb/status')]);
  showIndex(h);
  const list = cams || [], now = Date.now() / 1000;
  const stale = c => !c.lastWrite || now - c.lastWrite > STALE;

  // 摘要
  const bad = list.filter(stale).length;
  $('kCams').textContent = list.length;
  $('kCamsNote').innerHTML = !list.length ? '還沒有錄影' : bad ? `<span class="warn">${bad} 台超過 30 分鐘沒寫入</span>` : '<span class="good">全部正常寫入</span>';
  $('kSize').textContent = size(list.reduce((n, c) => n + c.bytes, 0));
  const days = list.flatMap(c => [c.firstDay, c.lastDay]).filter(Boolean).sort();
  $('kRange').textContent = days.length ? `${days[0]} ～ ${days.at(-1)}` : '';

  // 攝影機卡片
  $('cams').innerHTML = list.map(c => `<div class="card cam-card">
      <header>
        <div><h4>${esc(c.name)}</h4>${c.name !== c.id ? `<span class="dim">${esc(c.id)}</span>` : ''}</div>
        <span class="pill${stale(c) ? ' warn' : ''}">${stale(c) ? '超過 30 分鐘沒寫入' : '寫入中'}</span>
      </header>
      <dl class="meta">
        <dt>最後寫入</dt><dd>${c.lastWrite ? `${ago(c.lastWrite)}　<span class="dim">${fmtTime(c.lastWrite)}</span>` : '從未'}</dd>
        <dt>片段數</dt><dd>${c.segments.toLocaleString()}</dd>
        <dt>佔用空間</dt><dd>${size(c.bytes)}</dd>
        <dt>錄影日期</dt><dd>${esc(c.firstDay || '—')} ～ ${esc(c.lastDay || '—')}</dd>
      </dl>
    </div>`).join('') || '<div class="card empty">還沒有錄影（第一次啟動要等索引掃描完成）</div>';

  // Samba
  const st = (ok, name) => `<span class="${ok ? 'good' : 'warn'}">${name} ${ok ? '執行中' : '未執行'}</span>`;
  if (!smb) { $('kSmb').textContent = '—'; $('smb').textContent = '讀取失敗'; }
  else if (!smb.enabled) { $('kSmb').innerHTML = '<span class="pill off">已停用</span>'; $('smb').textContent = 'SMB_ENABLED=false'; }
  else {
    const ok = smb.smbd && smb.nmbd;
    $('kSmb').innerHTML = `<span class="pill${ok ? '' : ' bad'}">${ok ? '正常' : '異常'}</span>`;
    $('smb').innerHTML = `分享 <code>${esc(smb.share)}</code>　${st(smb.smbd, 'smbd')}　${st(smb.nmbd, 'nmbd')}`;
  }
  const sessions = Object.values(smb?.status?.sessions || {});
  $('sessions').innerHTML = sessions.map(s => `<tr>
      <td>${esc(s.remote_machine)}</td>
      <td>${esc(s.username)}</td>
      <td>${esc(s.session_dialect)}</td>
      <td>${fmtTime(Date.parse(s.creation_time) / 1000)}</td>
    </tr>`).join('') || '<tr><td colspan="4" class="dim">目前沒有連線（攝影機只在上傳時才會連線）</td></tr>';

  showAccess(smb);
  $('updated').textContent = `更新於 ${hms(now)}，每 30 秒自動更新`;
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
