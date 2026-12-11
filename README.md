# 小米攝影機 NAS 回放（xiaomi-nvr）

一個容器包辦三件事：

- **SMB1 分享**：給只支援 SMB1 的舊款小米攝影機寫入錄影，取代原本的 `dperson/samba` 容器。分享名稱、帳號、IP 都沿用，攝影機不用重設。
- **影片服務**：掃描錄影、產生一天一個 HLS 播放清單、無損匯出 mp4。
- **網頁介面**：回放頁（時間軸、快轉、倍速、匯出、畫面變動標記與縮圖清單）、狀態頁，手機可以加到主畫面。

| 用途 | 位址 |
|---|---|
| 攝影機寫入 | `\\192.168.50.220\Xiaomi_Backup`（macvlan） |
| 家中網頁（區網） | `http://192.168.50.220:8080`（macvlan，和攝影機同一個 IP） |
| 外出網頁（Tailscale） | `https://<主機名稱>.<tailnet>.ts.net/`（主機的 `tailscale serve` 代理到 `127.0.0.1:8090`） |

> **不要用「NAS 主機 IP:8090」**：8090 只綁在主機本機（`127.0.0.1`），給 `tailscale serve` 用。原因見第 4 節。

---

## 1. 部署：把 Dockge 裡的 xiaomi-samba 換成這個映像

不用另外開堆疊：原本的 `xiaomi-samba` 堆疊（`dperson/samba`）換成下面的 compose 就好，`command:` 的 dperson 參數、macvlan、IP、掛載路徑都一樣，攝影機不用重設。映像從 Docker Hub 拉（`boan991707/xiaomi-nvr`），NAS 上不用建置。

### 1.1 先備份原本的 compose

```bash
cd /opt/stacks/xiaomi-samba && sudo cp docker-compose.yml docker-compose.yml.dperson-backup
```

舊密碼就在這份檔案 `-u "xiaomi_cam;<密碼>"` 那一段，等一下要填到 `.env`。

### 1.2 在 Dockge 編輯 xiaomi-samba

compose 整份換成這份（和 repo 的 `compose.yaml` 相同，不含任何密碼與環境相關的值）：

```yaml
services:
  xiaomi-samba:
    image: ${IMAGE:-boan991707/xiaomi-nvr:latest}
    container_name: xiaomi-samba
    hostname: ${SMB_HOSTNAME:-XIAOMI-NAS}
    restart: unless-stopped
    environment:
      TZ: ${TZ:-Asia/Taipei}
      USERID: ${USERID:-1001}
      GROUPID: ${GROUPID:-1001}
      TOKEN: ${TOKEN:-}
      CAMERA_NAMES: ${CAMERA_NAMES:-}
      RESCAN_INTERVAL: ${RESCAN_INTERVAL:-2m}
      EXPORT_MAX_MINUTES: ${EXPORT_MAX_MINUTES:-180}
      SEG_CONCURRENCY: ${SEG_CONCURRENCY:-4}
      MOTION_ENABLED: ${MOTION_ENABLED:-true}
      MOTION_WORKERS: ${MOTION_WORKERS:-2}
    volumes:
      - ${RECORDINGS_HOST_DIR:?請在 .env 設定 RECORDINGS_HOST_DIR（主機上的錄影資料夾）}:/storage
      - ./data:/data
    command: >-
      -n -S -p
      -g "ntlm auth = yes"
      -g "hosts allow = ${LAN_SUBNET:?請在 .env 設定 LAN_SUBNET（區網網段）}"
      -g "hosts deny = 0.0.0.0/0"
      -u "${SMB_USER:-xiaomi_cam};${SMB_PASS:?請在 .env 設定 SMB_PASS（攝影機登入 SMB 的密碼）}"
      -s "${SMB_SHARE:-Xiaomi_Backup};/storage;yes;no;no;${SMB_USER:-xiaomi_cam}"
    networks:
      lan_macvlan:
        ipv4_address: ${SMB_IP:?請在 .env 設定 SMB_IP（容器的區網 IP）}
      default: {}
    ports:
      - "127.0.0.1:${WEB_PORT:-8090}:8080"

networks:
  lan_macvlan:
    driver: macvlan
    driver_opts:
      parent: ${LAN_PARENT:?請在 .env 設定 LAN_PARENT（主機網卡名稱，例如 enp3s0）}
    ipam:
      config:
        - subnet: ${LAN_SUBNET:?請在 .env 設定 LAN_SUBNET（區網網段）}
          gateway: ${LAN_GATEWAY:?請在 .env 設定 LAN_GATEWAY（區網閘道）}
```

下方的 `.env` 欄位填入（每個變數的說明見 repo 的 `.env.example`）：

```
IMAGE=boan991707/xiaomi-nvr:latest
TZ=Asia/Taipei
USERID=1001
GROUPID=1001

RECORDINGS_HOST_DIR=/home/data/xiaomi_backup

SMB_HOSTNAME=XIAOMI-NAS
SMB_USER=xiaomi_cam
SMB_PASS=<密碼>
SMB_SHARE=Xiaomi_Backup

LAN_PARENT=enp3s0
LAN_SUBNET=192.168.50.0/24
LAN_GATEWAY=192.168.50.1
SMB_IP=192.168.50.220

TOKEN=<網頁密碼>
WEB_PORT=8090
```

- 標「必填」的（`RECORDINGS_HOST_DIR`、`SMB_PASS`、`LAN_PARENT`、`LAN_SUBNET`、`LAN_GATEWAY`、`SMB_IP`）沒填，compose 會在解析階段就報錯並用中文說明缺什麼，不會啟動。
- **密碼裡有 `$`**：整個值用單引號包起來，例如 `SMB_PASS='ab$cd'`，或把 `$` 寫成 `$$`。沒處理的話 `$cd` 會被當成變數，展開成空字串。
- 密碼不要含 `;`、`"`、`\`：`;` 是 `-u` 參數的欄位分隔，`"`、`\` 會破壞 `command:` 的引號。
- `TOKEN` 留空等於網頁不設密碼。會從 Tailscale 連進來的話，一定要設。
- `USERID`／`GROUPID` 沿用 dperson 的名稱，等同其他容器常見的 `PUID`／`PGID`。

### 1.3 部署前確認展開結果

在 NAS 上（存檔後）執行：

```bash
cd /opt/stacks/xiaomi-samba && sudo docker compose config
```

逐項和備份的 `docker-compose.yml.dperson-backup` 比對，特別是 `command:` 裡的 `-u`、`-s`、`hosts allow`，以及 IP、網卡、錄影路徑要和原本一模一樣。`config` 的輸出會把 `$` 顯示成 `$$`（這是 compose 的跳脫寫法，實際傳進容器的是單一個 `$`）。

### 1.4 部署與驗證

按 Dockge 的「部署」。換映像時容器會重建，攝影機中斷不到一分鐘；舊 dperson 容器留下的匿名 volume 不會掛到新容器上。

1. log 裡要看到啟動摘要（密碼顯示 `***`）、`smbd version … started.`、`nmbd version … started.`、`影片服務啟動 :8080`、`index: 1 台攝影機、… 段`。smb.conf 有錯時容器會直接停止。
   ```bash
   docker logs xiaomi-samba 2>&1 | grep -E "entrypoint|smbd version|nmbd version|影片服務|index:" | head -20
   ```
2. 攝影機繼續寫入：幾分鐘內有新錄影進來，擁有者是 1001（攝影機每隔幾分鐘批次上傳，等 5～10 分鐘再看比較準）。
   ```bash
   ls -lt /home/data/xiaomi_backup/xiaomi_camera_videos/*/ | head
   ```
3. 區網打開 `http://192.168.50.220:8080/status.html`：「最後寫入」是綠色的幾分鐘前，攝影機上傳時下方會看到它的 SMB1（NT1）連線；回放頁能播放。
4. 主機執行 `sudo tailscale serve --bg http://127.0.0.1:8090` 之後，外出用 `https://<主機名稱>.<tailnet>.ts.net/` 能開（第 4 節）。

第一次啟動要掃描所有錄影建立索引（實測 2.5 萬個檔約 4 分鐘），這段時間網頁上看不到錄影；之後重啟只要零點幾秒。

### 1.5 有問題就回復

在 Dockge 編輯 xiaomi-samba，compose 換回備份的 `docker-compose.yml.dperson-backup` 內容（`image: dperson/samba`），按「部署」。或在 NAS 上：

```bash
cd /opt/stacks/xiaomi-samba && sudo cp docker-compose.yml.dperson-backup docker-compose.yml && sudo docker compose up -d
```

- 錄影檔兩邊共用，回復不會掉資料。dperson 預設也開回收站，刪掉的檔一樣在 `.deleted/`。
- 換回去後 `./data`（索引快取）留著沒關係，dperson 用不到。

> macvlan 的限制：**NAS 主機本身連不到 `192.168.50.220`**（網頁在主機上請用 `http://127.0.0.1:8090`）。要從 Linux 測 SMB，得在區網的另一台機器上執行：
> ```bash
> smbclient //192.168.50.220/Xiaomi_Backup -U xiaomi_cam --option='client min protocol=NT1' -c ls
> ```
> 新版 smbclient 預設最低只接受 SMB2，不加 `client min protocol=NT1` 會連不上。

---

## 2. 不用 Docker Hub，自己建置

把專案抓到 NAS，用 `compose.build.yaml` 疊在 `compose.yaml` 上，改成本機建置（映像名稱 `xiaomi-nvr:local`）。建置時會跑 Go 的單元測試，沒過就不會產生映像。

```bash
git clone https://github.com/je991707-star/xiaomi-nvr.git && cd xiaomi-nvr
cp .env.example .env   # 編輯 .env，填好必填的值
docker compose -f compose.yaml -f compose.build.yaml up -d --build
```

`.env` 和 `data/` 都在 `.gitignore` 裡，`git pull` 不會動到它們。

---

## 3. 更新

- 用 Docker Hub 的映像：Dockge 的「更新」按鈕就會拉最新的 `latest` 並重建容器。要固定版本就把 `.env` 的 `IMAGE` 改成例如 `boan991707/xiaomi-nvr:1.1`。
- 自己建置的：`git pull && docker compose -f compose.yaml -f compose.build.yaml up -d --build`。

### 發布映像（GitHub Actions → Docker Hub）

`.github/workflows/docker.yml` 會自動建置並推送：

| 動作 | Docker Hub 的 tag |
|---|---|
| push 到 `main` | `latest` |
| push tag `v1.1.0` | `1.1.0`、`1.1`、`latest` |
| pull request | 只建置（含單元測試），不推送 |

第一次設定：

1. Docker Hub → Account settings → Personal access tokens，建一個 token。權限選 **Read, Write, Delete**：只給 Read & Write 也能推映像，但同步說明頁那一步會失敗（不影響映像）。
2. GitHub repo → Settings → Secrets and variables → Actions → Secrets，新增 `DOCKERHUB_USERNAME`（`boan991707`）與 `DOCKERHUB_TOKEN`。
3. 要同時建 arm64：同一頁的 Variables 新增 `PLATFORMS=linux/amd64,linux/arm64`。

發新版本：

```bash
git tag v1.1.0 && git push origin v1.1.0
```

建置時會跑 Go 單元測試和前端時間測試，任何一個沒過就不會推送。CI 不需要 `.env`。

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
- 區網的 `.220:8080` 不受 `hosts allow` 限制（那只管 SMB），區網裡任何裝置都連得到，只靠 `TOKEN` 擋。

**想在 Android 裝成真正的 App（PWA）**：Chrome 只有在 HTTPS 下才會把網頁安裝成 App。區網的 `http://192.168.50.220:8080` 加到主畫面只會是一個開瀏覽器的捷徑，要用上面 Tailscale 的 `https://…ts.net/` 開啟，再「安裝應用程式」。iPhone 的 Safari 在 http 下「加入主畫面」就能全螢幕開啟。

---

## 5. 使用

### 回放頁
- 上方工具列：左邊是攝影機與日期（點開月曆，亮的日期才有錄影，下方有前一天／最新／後一天）；右邊是匯出、變動事件（數字是當天的事件數）、狀態頁（綠點＝攝影機都有在寫入，橘點＝有攝影機超過 30 分鐘沒寫入）。
- 時間軸：上方紅色標籤是目前播放的時間。左右拖曳，放開就跳過去，可以拖過午夜接到前一天或隔天（中間沒錄影的日子會跳過），午夜有分隔線和日期；點一下直接跳到那個時間；滑鼠停著會顯示那個位置的時間。灰色方塊是有錄影的時段，空檔會自動跳過；橘色方塊是畫面有變動的時段，寬度就是變動持續的時間。左下角 10分／1時／6時／24時、滾輪或雙指縮放（2 分鐘～24 小時）；24 時固定顯示那天的 00:00～24:00，紅線跟著播放位置走。藍色括號與藍底是匯出範圍。
- 控制列：中間是 −30 秒、−10 秒、播放／暫停、+10 秒、+30 秒，右邊是倍速；音量和全螢幕在影片右下角。
- 打開頁面時從最新的錄影開始。今天的錄影會一直更新；過去的某天播完，會接著播下一個有錄影的日期；播到最新的錄影時畫面會顯示「已播到最新的錄影」。
- 匯出：播到起點按「設為起點」，播到終點按「設為終點」，再按「下載 mp4」。匯出是無損的（原始 H.265 和原始聲音），起點會往前對齊到最近的關鍵幀（最多早 4 秒），中間沒錄影的空檔會直接接起來。同一時間只能匯出一段，一次最多 `EXPORT_MAX_MINUTES` 分鐘。合併期間畫面會顯示「匯出中」，合併完才開始下載；失敗會顯示原因（沒有錄影、已有另一段在匯出等）。
- 影片一開始是靜音的（瀏覽器規定自動播放必須靜音），按喇叭圖示打開聲音。
- 變動：工具列的「變動事件」列出當天畫面有變化的時段（縮圖、時間、長度），點一下跳過去；時間軸上用橘色方塊標出，按 `,`／`.` 跳到上一個／下一個變動（當天沒有了會往前一天或隔天找）。「隱藏微小變動」（預設開）會藏起只有一張快照、只動到 1～2 格的事件（多半是睡覺翻身或夜視雜訊），只影響顯示，切換馬上生效。新錄影大約一兩分鐘內分析完；第一次啟動時舊錄影從最新的往回補分析，還沒分析到的日子會顯示「分析中」。
- 變動設定（變動事件面板的「設定」）：調靈敏度，並在畫面上點或拖曳格子把不想偵測的地方設成忽略（例如攝影機的時間戳、會被風吹動的窗簾、窗外的光線）。設定只影響怎麼判斷，不用重新分析，存檔後馬上套用到所有日期。

| 按鍵 | 功能 |
|---|---|
| 空白鍵 | 播放／暫停 |
| ← / → | −10 秒／+10 秒 |
| Shift + ← / → | −30 秒／+30 秒 |
| 1 / 2 / 3 / 4 | 1x / 2x / 4x / 8x |
| F | 全螢幕 |
| , / . | 上一個／下一個變動 |

### 狀態頁
標題直接寫結論（「一切正常」或哪裡有問題），下面是攝影機台數、片段總數、佔用空間等數字，每台攝影機的最後寫入時間（超過 30 分鐘沒寫入會標成橘色）、佔用空間、錄影日期範圍、變動分析還剩幾段，Samba 是否執行中與目前連線的 SMB 裝置、「連線方式」（區網該連的 macvlan 位址與 Tailscale 用法），還有「重新掃描」按鈕。

---

## 6. 設定（`.env`）與環境變數

所有密碼、帳號、路徑、IP、網卡、網段、port、映像名稱、時區都放在 `.env`，compose 只用 `${變數}` 引用。完整清單和說明在 `.env.example`。

### `.env` 的變數（compose 用）

| 變數 | 預設 | 說明 |
|---|---|---|
| `IMAGE` | `boan991707/xiaomi-nvr:latest` | 映像；固定版本用 `…:1.1` |
| `TZ` | `Asia/Taipei` | 用來切「一天」的時區，網頁也照它顯示 |
| `USERID` / `GROUPID` | `1001` | 錄影檔案的擁有者；沿用 dperson 的名稱，**等同 `PUID` / `PGID`** |
| `RECORDINGS_HOST_DIR` | 必填 | 主機上的錄影資料夾，掛到容器的 `/storage`（可讀寫，攝影機要寫入） |
| `SMB_HOSTNAME` | `XIAOMI-NAS` | 容器 hostname，也是 SMB 的 netbios 名稱 |
| `SMB_USER` / `SMB_PASS` | `xiaomi_cam` / 必填 | 攝影機登入 SMB 的帳號密碼 |
| `SMB_SHARE` | `Xiaomi_Backup` | 分享名稱 |
| `LAN_PARENT` | 必填 | macvlan 接的主機網卡，例如 `enp3s0` |
| `LAN_SUBNET` / `LAN_GATEWAY` | 必填 | 區網網段與閘道；網段也是 SMB 的 `hosts allow`，其他來源一律拒絕 |
| `SMB_IP` | 必填 | 容器的區網 IP（攝影機與區網看網頁都連這個） |
| `TOKEN` | 空 | 網頁／API 的密碼，留空就不驗證 |
| `WEB_PORT` | `8090` | 網頁綁在主機 `127.0.0.1` 的 port，給 `tailscale serve` 用 |
| `CAMERA_NAMES` | 空 | 幫攝影機取名，格式 `資料夾ID=名稱;ID2=名稱2`，例如 `788b2a0c1234=客廳` |
| `RESCAN_INTERVAL` | `2m` | 多久掃描一次新錄影（最少 `10s`） |
| `EXPORT_MAX_MINUTES` | `180` | 單次匯出上限（分鐘） |
| `SEG_CONCURRENCY` | `4` | 同時轉封裝播放片段的 ffmpeg 數量上限，多人同時看或 CPU 較弱時可以調整 |
| `MOTION_ENABLED` | `true` | 畫面變動偵測，`false` 關閉 |
| `MOTION_WORKERS` | `2` | 同時分析幾段錄影（`nice 19`，不搶播放的 CPU）。第一次啟動會從最新的錄影往回補分析，約 2.8 萬段在 4 核 8 緒的 Xeon 上 2 個約 2.5 小時、4 個約 1.3 小時 |

容器啟動時會在 log 印出生效的設定（密碼顯示 `***`），可以用來確認 `.env` 有沒有讀到。索引快取和匯出暫存放在堆疊資料夾的 `./data`。

### dperson/samba 參數（相容模式）

`compose.yaml` 的 `command:` 用的是舊 `dperson/samba` 的參數，容器看到參數就自動切到相容模式：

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

### 不用參數：環境變數模式

`command:` 沒有參數時改用下面的環境變數產生 Samba 設定（測試堆疊 `test/compose.test.yaml` 用的就是這種）。兩種同時出現時以參數為準。

| 變數 | 預設 | 說明 |
|---|---|---|
| `SMB_ENABLED` | `true` | 改成 `false` 就不啟動 Samba（例如換成新款攝影機之後） |
| `SMB_USER` / `SMB_PASS` | 必填 | 帳號密碼 |
| `SMB_SHARE` | `Xiaomi_Backup` | 分享名稱 |
| `SMB_HOSTS_ALLOW` | `192.168.50.0/24` | 允許連 SMB 的來源，其他一律拒絕 |
| `RECORDINGS_DIR` | `/recordings` | 錄影資料夾（容器內路徑） |

---

## 7. 常見問題

- **區網用「主機 IP:8090」連不上**：這是設計上的，請改連 `http://192.168.50.220:8080`（見第 4 節）。
- **剛啟動時網頁看不到錄影**：第一次要掃描兩萬多個檔，大約 4 分鐘，掃完會自動出現。之後重啟只要零點幾秒（快取在 `./data/index.json`）。
- **Firefox 不能播**：錄影是 H.265（HEVC），Firefox 不支援。請用 Chrome、Edge 或 Safari（iOS 17.1 以上）。
- **網頁顯示的時間和畫面上攝影機壓的時間差幾秒**：攝影機檔名裡的開始時間本身就有 ±1～5 秒的誤差，影片播放本身是連續的，不受影響。
- **攝影機寫不進去**：
  - 確認 `SMB_IP`（`.220`）沒被其他裝置佔用。
  - 看 `docker logs xiaomi-samba` 開頭的啟動摘要與 smbd 的錯誤。
  - `SMB_PASS` 要和舊的一樣（密碼有 `$` 要加單引號，見 1.2）。
- **`docker compose config` 報「required variable … is missing a value」**：`.env` 少了訊息裡那個必填變數。
- **匯出時出現「已有其他範圍的匯出在進行」**：不同範圍同時只做一個匯出，等前一個完成再試。同一範圍重複下載、續傳或多連線下載不受影響（結果會保留 10 分鐘）。
- **出國時時間對不上？** 不會：網頁一律用 NAS 的時區（`TZ`）顯示時間，和瀏覽器所在的時區無關。

更多實作細節見 `Readme_Architecture.md`，測試紀錄見 `TESTING.md`。
