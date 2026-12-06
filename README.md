# 小米攝影機 NAS 回放（xiaomi-nvr）

一個容器包辦三件事：

- **SMB1 分享**：給只支援 SMB1 的舊款小米攝影機寫入錄影，取代原本的 `dperson/samba` 容器。分享名稱、帳號、IP 都沿用，攝影機不用重設。
- **影片服務**：掃描錄影、產生一天一個 HLS 播放清單、無損匯出 mp4。
- **網頁介面**：回放頁（時間軸、快轉、倍速、匯出）、狀態頁，手機可以加到主畫面。

| 用途 | 位址 |
|---|---|
| 攝影機寫入 | `\\192.168.50.220\Xiaomi_Backup`（macvlan） |
| 家中網頁（區網） | `http://192.168.50.220:8080`（macvlan，和攝影機同一個 IP） |
| 外出網頁（Tailscale） | `https://<主機名稱>.<tailnet>.ts.net/`（主機的 `tailscale serve` 代理到 `127.0.0.1:8090`） |

> **不要用「NAS 主機 IP:8090」**：8090 只綁在主機本機（`127.0.0.1`），給 `tailscale serve` 用。原因見第 4 節。

---

## 1. 建立 Dockge 堆疊

Dockge 只管理 `/opt/stacks` 底下的堆疊（預設值，以 Dockge compose 裡的 `DOCKGE_STACKS_DIR` 為準）。`compose.yaml` 用 `build: .` 在 NAS 上建置映像，所以**整個專案資料夾**都要放進堆疊目錄，只貼 compose 內容是不夠的。

### 1.1 從 GitHub 抓到 NAS

```bash
sudo git clone https://github.com/je991707-star/xiaomi-nvr.git /opt/stacks/xiaomi-nvr
```

`.env` 和 `data/` 都在 `.gitignore` 裡，之後 `git pull` 不會動到它們。

### 1.2 設定 `.env`

在 Dockge 打開 `xiaomi-nvr` 堆疊（沒出現的話重新整理頁面），按「編輯」，在下方的 `.env` 欄位填入：

```
SMB_PASS=和舊 xiaomi-samba 容器一樣的密碼
TOKEN=網頁登入用的密碼
```

- `SMB_PASS` 必填：沒填的話 compose 會直接報錯，不會啟動。舊密碼在舊 xiaomi-samba 堆疊的 compose 裡，`-u "xiaomi_cam;<密碼>"` 那一段。
- `TOKEN` 留空等於網頁不設密碼。會從 Tailscale 連進來的話，建議一定要設。
- 也可以直接編輯 `/opt/stacks/xiaomi-nvr/.env`，範本見 `.env.example`。`.env` 不會進 git。

### 1.3 先建好映像（可選，縮短停機時間）

在舊容器還在跑的時候先建置，換容器時只會停幾秒：

```bash
cd /opt/stacks/xiaomi-nvr && sudo docker compose build
```

建置時會跑 Go 的單元測試，測試沒過就不會產生映像。

第一次啟動要掃描所有錄影建立索引（實測 2.5 萬個檔約 4 分鐘），這段時間網頁上看不到錄影；之後重啟只要零點幾秒。

---

## 2. 從舊的 xiaomi-samba 容器搬過來

兩個容器用同一個 IP（`.220`），macvlan 網段也一樣，所以**不能同時存在**。以下用 `/path/to/xiaomi-samba` 代表舊堆疊所在的資料夾。

1. **停掉舊容器**（`down` 才會把舊的 macvlan 網路一起刪掉）：
   ```bash
   cd /path/to/xiaomi-samba && docker compose down
   ```
2. **在 Dockge 按「啟動」**。如果沒有先建好映像，這時候會先建置，大約需要 1～2 分鐘。
3. **確認**：
   - log 裡要看到 `smbd version … started.`、`nmbd version … started.`、`影片服務啟動 :8080`、`index: 1 台攝影機、… 段`。smb.conf 有錯或缺 `SMB_PASS` 時，容器會直接停止。
     ```bash
     docker logs xiaomi-nvr 2>&1 | grep -E "smbd version|nmbd version|影片服務|index:" | head
     ```
   - 幾分鐘內有新錄影進來，擁有者是 `xiaomi_cam`（1001）：
     ```bash
     ls -lt /home/data/xiaomi_backup/xiaomi_camera_videos/*/ | head
     ```
     攝影機是每隔幾分鐘批次上傳，等 5～10 分鐘再看比較準。
   - 打開 `http://192.168.50.220:8080/status.html`，「最後寫入」是綠色的幾分鐘前。攝影機上傳時，下方會看到它的 SMB1（NT1）連線。
   - 回放頁能播放。
4. **有問題就回復**：
   ```bash
   cd /opt/stacks/xiaomi-nvr && docker compose down
   cd /path/to/xiaomi-samba && docker compose up -d
   ```
   - 要用 `down`：Dockge 的「停止」不會刪掉 macvlan 網路，舊容器會因為網段衝突起不來。
   - 不要按 Dockge 的「刪除」：它會把 `/opt/stacks/xiaomi-nvr` 整個資料夾刪掉。
   - 錄影檔兩邊共用，回復不會掉資料。
5. 跑幾天都沒問題，再刪掉 `/path/to/xiaomi-samba/`。

> macvlan 的限制：**NAS 主機本身連不到 `192.168.50.220`**（網頁在主機上請用 `http://127.0.0.1:8090`）。要從 Linux 測 SMB，得在區網的另一台機器上執行：
> ```bash
> smbclient //192.168.50.220/Xiaomi_Backup -U xiaomi_cam --option='client min protocol=NT1' -c ls
> ```
> 新版 smbclient 預設最低只接受 SMB2，不加 `client min protocol=NT1` 會連不上。

---

## 3. 更新程式

Dockge 的「更新」按鈕只會 `pull` 映像，不會重新建置本機的 `build: .`。所以要更新時，先抓最新的程式，再重新建置：

```bash
cd /opt/stacks/xiaomi-nvr && sudo git pull && sudo docker compose up -d --build
```

---

## 4. 網路與 Tailscale（外出觀看）

容器接兩個網路：

| 網路 | 用途 |
|---|---|
| `lan_macvlan`（`192.168.50.220`） | SMB 給攝影機，以及**區網看網頁**：`http://192.168.50.220:8080` |
| `default`（bridge） | 只發布 `127.0.0.1:8090:8080`，給主機上的 `tailscale serve` 代理 |

**為什麼區網不能連「主機 IP:8090」**：區網裝置（192.168.50.x）連主機的 8090 時，Docker 轉進 bridge 會保留來源 IP。容器回覆時發現目的地在 192.168.50.0/24，而 macvlan 網卡就在這個網段，於是回覆直接從 macvlan 送出，不走回 bridge。這就是非對稱路由，裝置收到的回覆來源不對，連線會失敗。直接連 macvlan 的 `.220:8080`，進出都走同一張網卡，就沒有這個問題。

**外出（Tailscale）**：Tailscale 裝在 Debian 主機上就好，不需要 subnet router。在主機執行一次：

```bash
sudo tailscale serve --bg http://127.0.0.1:8090
```

之後用 `https://<主機名稱>.<tailnet>.ts.net/` 開啟（要先在 Tailscale 管理後台開啟 HTTPS 憑證）。由主機上的 tailscale 代理連到 `127.0.0.1:8090`，容器的回覆會走回 bridge，路徑是對稱的。`tailscale serve` 的設定會保留，主機重開後仍有效；要取消用 `sudo tailscale serve reset`。

- SMB 只在區網的 `.220` 上，不會經過 Tailscale。也不應該經過，SMB1 有已知漏洞。
- 從外面連的話，**一定要設 `TOKEN`**。
- 區網的 `.220:8080` 不受 `SMB_HOSTS_ALLOW` 限制（那只管 SMB），區網裡任何裝置都連得到，只靠 `TOKEN` 擋。

**想在 Android 裝成真正的 App（PWA）**：Chrome 只有在 HTTPS 下才會把網頁安裝成 App。區網的 `http://192.168.50.220:8080` 加到主畫面只會是一個開瀏覽器的捷徑，要用上面 Tailscale 的 `https://…ts.net/` 開啟，再「安裝應用程式」。iPhone 的 Safari 在 http 下「加入主畫面」就能全螢幕開啟。

---

## 5. 使用

### 回放頁
- 上方：攝影機、日期（‹ 前一個有錄影的日期／日曆／› 後一個）、目前播放的時間、「狀態」。
- 時間軸：紅線就是目前時間。左右拖曳，放開就跳過去；點一下直接跳到那個時間；滾輪或雙指縮放（2 分鐘～24 小時）。綠色是有錄影的時段，空檔會自動跳過。
- 今天的錄影會一直更新；過去的某天播完，會接著播下一個有錄影的日期。
- 匯出：播到起點按「設為起點」，播到終點按「設為終點」，再按「下載 mp4」。匯出是無損的（原始 H.265 和原始聲音），起點會往前對齊到最近的關鍵幀（最多早 4 秒），中間沒錄影的空檔會直接接起來。同一時間只能匯出一段，一次最多 `EXPORT_MAX_MINUTES` 分鐘。
- 影片一開始是靜音的（瀏覽器規定自動播放必須靜音），按 🔇 打開聲音。

| 按鍵 | 功能 |
|---|---|
| 空白鍵 | 播放／暫停 |
| ← / → | −10 秒／+10 秒 |
| Shift + ← / → | −1 分鐘／+1 分鐘 |
| 1 / 2 / 3 / 4 | 1x / 2x / 4x / 8x |
| F | 全螢幕 |

### 狀態頁
每台攝影機的最後寫入時間（超過 30 分鐘沒寫入會顯示 ⚠）、佔用空間、錄影日期範圍、索引掃描時間、Samba 是否執行中與目前連線的裝置、「連線方式」（區網該連的 macvlan 位址與 Tailscale 用法），還有「重新掃描」按鈕。

---

## 6. 環境變數

| 變數 | compose 裡的值 | 說明 |
|---|---|---|
| `TZ` | `Asia/Taipei` | 用來切「一天」的時區 |
| `PUID` / `PGID` | `1001` | 錄影檔案的擁有者，和舊容器一樣 |
| `SMB_ENABLED` | `true` | 改成 `false` 就不啟動 Samba（例如換成新款攝影機之後） |
| `SMB_USER` / `SMB_PASS` | `xiaomi_cam` / `.env` | 攝影機登入 SMB 的帳號密碼 |
| `SMB_SHARE` | `Xiaomi_Backup` | 分享名稱 |
| `SMB_HOSTS_ALLOW` | `192.168.50.0/24` | 允許連 SMB 的網段，其他一律拒絕 |
| `TOKEN` | `.env` | 網頁／API 的密碼，留空就不驗證 |
| `CAMERA_NAMES` | 空 | 幫攝影機取名，格式 `資料夾ID=名稱;ID2=名稱2`，例如 `788b2a0c1234=客廳` |
| `RESCAN_INTERVAL` | `2m` | 多久掃描一次新錄影（最少 `10s`） |
| `RECORDINGS_DIR` | `/recordings` | 錄影資料夾（容器內路徑） |
| `EXPORT_MAX_MINUTES` | `180` | 單次匯出上限（分鐘） |
| `SEG_CONCURRENCY` | `4`（沒設時） | 同時轉封裝播放片段的 ffmpeg 數量上限，多人同時看或 CPU 較弱時可以調整 |

另外也可以直接用舊 `dperson/samba` 的參數（`command:` 裡的 `-n -S -p -g -u -s`，以及 `USERID`／`GROUPID`），容器會自動切到相容模式，兩種都有時以參數為準：

| 參數 | 作用 |
|---|---|
| `-n` | 啟動 nmbd（NetBIOS） |
| `-S` | 最低協定 NT1（SMB1） |
| `-p` | 啟動時修正分享資料夾最上層的擁有者與權限 |
| `-r` | 關掉回收站（預設開，刪掉的檔移到分享內的 `.deleted/`） |
| `-g "設定"` | 加一行 `[global]` 設定，可重複 |
| `-u "帳號;密碼[;UID;群組;GID]"` | 建 SMB 帳號 |
| `-s "名稱;路徑;browse;readonly;guest;users"` | 建分享；第一個分享的路徑就是錄影資料夾（除非有設 `RECORDINGS_DIR`） |

其他 dperson 參數會印警告後略過。workgroup 是 `MYGROUP`，netbios 名稱是 compose 的 `hostname:`。

錄影 `/home/data/xiaomi_backup` 掛到容器的 `/recordings`（攝影機要寫入，所以是可讀寫）；索引快取和匯出暫存放在堆疊資料夾的 `./data`。

---

## 7. 常見問題

- **區網用「主機 IP:8090」連不上**：這是設計上的，請改連 `http://192.168.50.220:8080`（見第 4 節）。
- **剛啟動時網頁看不到錄影**：第一次要掃描兩萬多個檔，大約 4 分鐘，掃完會自動出現。之後重啟只要零點幾秒（快取在 `./data/index.json`）。
- **Firefox 不能播**：錄影是 H.265（HEVC），Firefox 不支援。請用 Chrome、Edge 或 Safari（iOS 17.1 以上）。
- **網頁顯示的時間和畫面上攝影機壓的時間差幾秒**：攝影機檔名裡的開始時間本身就有 ±1～5 秒的誤差，影片播放本身是連續的，不受影響。
- **攝影機寫不進去**：
  - 確認舊容器已經 `down`。
  - 確認 `.220` 沒被其他裝置佔用。
  - 看 `docker logs xiaomi-nvr` 裡 smbd 的錯誤。
  - `SMB_PASS` 要和舊的一樣。
- **匯出時出現「已有其他範圍的匯出在進行」**：不同範圍同時只做一個匯出，等前一個完成再試。同一範圍重複下載、續傳或多連線下載不受影響（結果會保留 10 分鐘）。
- **出國時時間對不上？** 不會：網頁一律用 NAS 的時區（`TZ`）顯示時間，和瀏覽器所在的時區無關。

更多實作細節見 `Readme_Architecture.md`，測試紀錄見 `TESTING.md`。
