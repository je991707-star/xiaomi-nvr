# 架構說明

單一容器（`xiaomi-nvr`）同時提供：給舊款小米攝影機寫入的 SMB1 分享、影片服務（Go）、網頁介面。

## 目錄

| 路徑 | 內容 |
|---|---|
| `README.md` | 使用說明：建立 Dockge 堆疊、從舊容器搬家與回復、更新、Tailscale、使用方式 |
| `TESTING.md` | 測試紀錄（測了什麼、結果、哪些沒測到） |
| `PRODUCT.md` | 給 Impeccable 設計技能讀的產品說明（使用者、定位、限制、原則），之後的 UI 設計以它為準 |
| `.impeccable/config.json` | Impeccable 設定（開啟設計檢查 hook）；`.impeccable/config.local.json` 與 `.claude/`（技能、agents、本機 hooks 設定）是本機安裝產物，不進 git，用 `npx impeccable install --providers=claude --scope=project` 重裝 |
| `Dockerfile` | 映像建置 |
| `.github/workflows/docker.yml` | GitHub Actions：建置映像並推到 Docker Hub、同步說明頁 |
| `DOCKERHUB.md` | Docker Hub 說明頁（精簡版 README） |
| `compose.yaml` | 正式部署：取代 Dockge 的 xiaomi-samba 堆疊，用 Docker Hub 映像與 dperson 參數，SMB 走 macvlan、網頁走 bridge |
| `compose.build.yaml` | 疊在 `compose.yaml` 上改成本機建置 |
| `.env.example` | `.env` 範本：compose 用到的所有變數與說明，`.env` 不進 git |
| `test/.env.example` | 測試堆疊用的 `test/.env` 範本 |
| `rootfs/` | 原樣複製進映像根目錄的檔案（入口 `usr/local/bin/entrypoint`、s6 服務、腳本） |
| `app/` | 影片服務（Go，只用標準函式庫），`app/web/` 是用 embed 包進執行檔的網頁 |
| `app/web/vendor/` | hls.js 1.7.4（`hls.min.js` 與授權檔），放在專案裡，不從 CDN 載入 |
| `test/compose.test.yaml` | 開發測試用堆疊 |
| `test/compose.net.yaml` | 網路驗證用堆疊（macvlan + bridge，驗證非對稱路由） |
| `test/compose.compat.yaml` | dperson/samba 相容模式測試堆疊（參數和舊 xiaomi-samba 堆疊相同） |
| `test/gen-fake.sh` | 產生仿小米的假錄影 |
| `test/verify.sh` | 影片服務驗證（假錄影） |
| `test/verify-real.sh` | 用真實錄影做唯讀驗證 |

## 實際錄影格式

- 影片是 **HEVC（H.265）Main**，`hvc1`，1920×1088，約 15fps（實際是變動幀率），沒有 B 幀，約每 4 秒一個關鍵幀。
- 聲音是 **PCM A-law 8kHz 單聲道**。有些檔的音軌比影片長約 2 秒，所以 `mvhd`（最長那一軌）不能當作片段長度。
- 容器是 `mp42` 品牌，結構接近 QuickTime：ffmpeg 的 mp4 封裝器不收 A-law，要用 mov 封裝器才寫得出同樣的檔。
- 錄影根目錄有 `.deleted/`（攝影機自己用的），索引會略過。
- 檔名裡的時間不精確：相鄰兩檔的開始時間差減去前一檔長度，常見 ±1~3 秒、偶爾 5 秒（檔案其實是連續的）。所以網頁顯示的時間和畫面上攝影機自己壓的時間可能差幾秒；播放位置不受影響，因為播放清單是按片段順序接起來的。

## Dockerfile

- 兩階段建置：`golang:1.27-alpine` 先執行 `go vet`、`go test`（測試沒過就建置失敗），再編出靜態執行檔 `/usr/local/bin/nvr`。
- 編譯階段用 `--platform=$BUILDPLATFORM`，以 `TARGETOS`／`TARGETARCH` 交叉編譯：多平台建置時 Go 不用在 QEMU 模擬下跑，只有最後的 `apk add` 需要模擬。
- 不需要 `.env`：`.env` 只給 compose 用，`COPY` 也只複製 `app/`、`rootfs/`。
- `HEALTHCHECK` 打 `/api/health`。
- 基底 `alpine:3.25`，`apk` 安裝 `samba samba-client s6-overlay ffmpeg tzdata`。s6-overlay 用 Alpine 套件，不從 GitHub 下載。`samba-client` 提供容器內的 `smbclient`，用來除錯。
- `COPY rootfs/ /` 之後 `chmod +x` 服務腳本：從 Windows 複製過來的檔案沒有執行權限。`.gitattributes` 強制 LF，避免 CRLF 讓 shell 腳本壞掉。
- `S6_KEEP_ENV=1`：服務腳本直接讀得到 compose 的環境變數，不需要 `with-contenv`。
- `S6_BEHAVIOUR_IF_STAGE2_FAILS=2`：初始化（例如缺 `SMB_PASS`）失敗時，容器直接停止，不會半殘地跑下去。
- `ENTRYPOINT` 是 `/usr/local/bin/entrypoint`，解析完參數後 `exec /init`（s6-overlay）。

### `rootfs/usr/local/bin/entrypoint`：兩種設定方式

- **沒有參數 → 環境變數模式**：用 `SMB_*`（由 `init-smb` 產生 smb.conf），錄影 `RECORDINGS_DIR`（預設 `/recordings`）。
- **有參數 → dperson/samba 相容模式**：把舊 `dperson/samba` 堆疊的 `command:` 原封不動搬過來就能用。兩種同時出現時以參數為準，log 會說明。
- s6-overlay 的 `/init` 會把 CMD 當成主程式執行，所以參數不能直接傳給它：這裡用 `getopts` 解析完，寫成 `/etc/xiaomi-nvr/` 底下的檔案（每次啟動清掉重寫、目錄 700），再不帶參數 `exec /init`。`export` 的變數靠 `S6_KEEP_ENV=1` 傳給服務。
- `USERID`／`GROUPID` 等同 `PUID`／`PGID`（預設 1001）。
- 支援的參數：
  - `-n`：啟動 nmbd（沒給就不跑 nmbd，寫在 `nmbd` 檔）。
  - `-S`：`server min protocol = NT1`（沒給是 `SMB2_10`）。
  - `-p`：啟動時修正分享資料夾最上層的擁有者與權限（不遞迴，寫在 `fix-perms` 檔）。
  - `-r`：關掉回收站。預設和 dperson 一樣開啟：`vfs objects = recycle`，刪掉的檔移到分享內的 `.deleted/`（`keeptree`、`versions`、不限大小）。
  - `-g "設定"`：可重複，原樣加到 `[global]` 最後（可以覆蓋前面的預設）。
  - `-u "帳號;密碼[;UID;群組;GID]"`：寫進 `users`（欄位用 `\037` 分隔，因為空白類 IFS 會合併連續的空欄位；檔案 600，`init-smb` 用完就刪），log 只印 `***`。
  - `-s "名稱;路徑;browse;readonly;guest;users"`：省略的欄位照 dperson 預設（都是 `yes`、`users=all`），不是 yes/no 會警告並用預設；`users` 不是 `all` 才加 `valid users`（逗號換成空白）；每個分享都有 dperson 的 `veto files` 與 `delete veto files = yes`。第 7 欄以後（admins、writelist、comment）只警告。
  - 其他 dperson 參數（`-c -G -h -i -I -w -W`）、不認得的參數、缺參數值：印警告後略過，容器照常啟動。
- `[global]` 照 dperson 的預設：`workgroup = MYGROUP`、`netbios name` = 主機名稱（前 15 字元，compose 的 `hostname:`）、`map to guest = bad user`、關印表機、`create/force create mode 0664`、`directory/force directory mode 0775`、`force user`／`force group`（先寫成 `@FORCE_USER@`／`@FORCE_GROUP@`，由 `init-smb` 換成 PUID/PGID 對應的帳號名稱），所以不管哪個帳號登入，檔案擁有者都固定是 PUID:PGID。
- 錄影資料夾：`RECORDINGS_DIR` 有設就用它，否則用第一個 `-s` 的路徑（影片在其下的 `xiaomi_camera_videos/`）。
- 啟動時印出生效的設定摘要，密碼一律遮成 `***`：相容模式印使用者、分享、協定、nmbd、回收站、`-g` 設定；環境變數模式印 SMB 帳號、分享、允許來源（或 SMB 停用）。兩種模式最後都由 `common()` 印錄影資料夾、擁有者、時區、網頁密碼有沒有設、攝影機名稱、掃描間隔、匯出上限、片段並發，用來確認 `.env` 有沒有讀到。

## `.github/workflows/docker.yml`

- 觸發：push 到 `main` → 推 `latest`；push `v*` tag → 推版本號（`v1.1.0` → `1.1.0`、`1.1`）與 `latest`（metadata-action 的 `latest=auto`）；pull request 只建置不推送、不登入；也可以手動執行。
- 映像名稱 `<DOCKERHUB_USERNAME>/xiaomi-nvr`，不寫死帳號。「映像名稱」步驟先用 `tr -d '[:space:]'` 去掉 secret 裡的空白與換行（貼上時常多帶換行，metadata-action 會把換行當成兩個映像名稱，產生 `/xiaomi-nvr:latest` 這種無效 tag），登入、映像、說明頁都用處理過的值；pull request 拿不到 secrets 時用 `local/xiaomi-nvr` 當名稱（只建置）。
- 步驟：checkout → 前端時間測試（`test/web-time.test.js`，系統時區 Asia/Tokyo、America/Los_Angeles、UTC 各一次）→ 映像名稱 → buildx → 登入 → metadata → build-push（`cache-from/to: type=gha`，`mode=max`）→ 同步 Docker Hub 說明頁。Go 的單元測試在 Dockerfile 裡跑，失敗整個 job 就失敗、不會推送。
- 平台：`env.PLATFORMS` = repo 變數 `PLATFORMS`，沒設就是 `linux/amd64`。設成 `linux/amd64,linux/arm64` 時才執行 setup-qemu。
- 說明頁：`peter-evans/dockerhub-description` 只在 push 到 `main` 時把 `DOCKERHUB.md` 與一行簡介同步上去。這個 action 要求 token 有 Read, Write, Delete 權限；只有 Read & Write 時會失敗，所以設 `continue-on-error`，不影響映像推送。
- `concurrency` 同一個 ref 只留最新一次執行；`permissions: contents: read`。

## s6-overlay 服務（`rootfs/etc/s6-overlay/`）

| 服務 | 類型 | 說明 |
|---|---|---|
| `init-smb` | oneshot | 執行 `scripts/init-smb` |
| `smbd` | longrun，依賴 `init-smb` | `smbd --foreground --no-process-group --debug-stdout` |
| `nmbd` | longrun，依賴 `init-smb` | `nmbd ...`（NetBIOS，讓攝影機搜尋得到）；相容模式沒給 `-n` 時改成 `sleep infinity` |
| `nvr` | longrun | 影片服務 `/usr/local/bin/nvr`，不依賴 Samba |

- 要啟動的服務列在 `user-bundles.d/user/contents.d/`。舊位置 `s6-rc.d/user` 在 s6-overlay 3.2 已經不建議使用。
- `SMB_ENABLED` 不是 `true` 時，`smbd`/`nmbd` 的 run 腳本改成執行 `sleep infinity`，不啟動 Samba。

### `scripts/init-smb`

相容模式（`/etc/xiaomi-nvr/smb.conf` 存在）：

1. 確保有 GID=`PGID` 的群組（沒有就建 `smb`）和 UID=`PUID` 的帳號（沒有就建 `smbuser`），當作 `force user`／`force group`。
2. 逐筆讀 `users` 建帳號（有群組/GID 就先建群組，沒給 UID 自動配）並 `smbpasswd -s -a`，讀完刪掉 `users`。
3. 把佔位字換成帳號名稱後寫到 `/etc/samba/smb.conf`；有 `-p` 就對每個分享路徑做最上層 `chown PUID:PGID`、`chmod 0775`，否則只 `mkdir -p`。
4. `testparm` 驗證後結束，不走下面的環境變數流程。

環境變數模式：

1. 檢查 `SMB_USER`、`SMB_PASS`，缺少就以非 0 結束（容器停止）。
2. 依照 `PUID`/`PGID` 建立群組與使用者（重啟時已存在就略過）。
3. 用環境變數產生 `/etc/samba/smb.conf`，內容和舊的 `dperson/samba` 容器（`-n -S -p`、`ntlm auth = yes`、hosts allow/deny）等價：
   - `server min protocol = NT1`
   - `ntlm auth = yes`（testparm 顯示為 `ntlmv1-permitted`）
   - `hosts allow = $SMB_HOSTS_ALLOW`、`hosts deny = 0.0.0.0/0`
   - 分享 `$SMB_SHARE`，路徑 `$RECORDINGS_DIR`（預設 `/recordings`）：不可瀏覽、不允許 guest、`valid users`/`force user`、檔案 0664、資料夾 0775
4. `smbpasswd -s -a` 設定密碼（從 stdin 傳入，不會出現在命令列）。
5. 只對 `$RECORDINGS_DIR` 最上層執行 `chown PUID:PGID`、`chmod 0775`，不遞迴：上萬個舊檔每次啟動都 chown 太慢，而且舊檔本來就是 1001。
6. `testparm` 驗證設定。

## 影片服務（`app/`）

固定路徑：錄影根目錄 `/recordings/xiaomi_camera_videos`、快取 `/data/index.json`、匯出暫存 `/data/tmp`（啟動時清空）、變動偵測 `/data/motion`。
讀取的環境變數：`TOKEN`、`CAMERA_NAMES`、`RESCAN_INTERVAL`（最少 10s）、`EXPORT_MAX_MINUTES`、`SEG_CONCURRENCY`（預設 4）、`MOTION_ENABLED`（預設 true）、`MOTION_WORKERS`（預設 2）、`SMB_ENABLED`、`SMB_SHARE`、`LISTEN`（預設 `:8080`）。時區用 `TZ`。

### `index.go`：索引

- 掃描 `<攝影機ID>/<YYYYMMDDHH>/<MM>M<SS>S_<unix>.mp4`。開始時間取檔名裡的 unix 秒，「哪一天」用 `TZ` 的本地日期切，跨過午夜的片段算在開始那天。以 `.` 開頭的資料夾略過。
- 修改時間在 20 秒內的檔視為還在寫，這次不收。但 `bytes`、`lastWrite` 會算進去，給狀態頁用。
- 片段長度：直接解析 mp4 box，從 `moov/trak/mdia` 找 `hdlr = vide` 那一軌的 `mdhd` 取長度。沒有影片軌才退回用 `mvhd`。支援 64 位元 box 長度，moov 在檔頭或檔尾都可以。
- 快取以「路徑 + 大小 + 修改時間」為鍵存在 `/data/index.json`，大小或時間沒變就不重新解析。解析失敗的檔記成長度 0，不放進索引，也不會每次重試。
- 每次掃描建好新資料再整個換掉（RWMutex），API 不會讀到掃到一半的狀態。`scanMu` 讓定時掃描和 `POST /api/rescan` 不會重疊。
- 實測（2.47 萬個真實檔）：第一次冷掃描約 4 分鐘，這段時間 API 是空的；有快取之後約 0.1 秒。
- `Day()` 回傳當天片段，`off` 是播放清單裡的累積位置（空檔已壓縮）。`Find()` 用二分搜尋，`Range()` 給匯出用。

### `media.go`：HLS 與匯出

- `GET /hls/{id}/{YYYY-MM-DD}.m3u8`：一個 mp4 一段，`#EXTINF` 用影片軌長度，片段網址是 `/seg/{id}/{unix}.ts?off=<累積位置>`，有帶 `?t=` 就附在每段後面。過去的日期是 `VOD` 加 `ENDLIST`；今天是 `EVENT`、不加 `ENDLIST`，播放器會定期重抓清單。
- `GET /seg/{id}/{unix}.ts?off=`：片段只用索引查路徑（不從網址組路徑）。ffmpeg 參數：
  - `-c:v copy`：HEVC 不重新編碼。
  - 音軌 A-law 轉 AAC 16kHz 單聲道 32k：MPEG-TS 和瀏覽器都不支援 A-law。
  - `-t <影片長度>`：切掉比影片長的音軌。
  - `-output_ts_offset off`、`-muxdelay 0 -muxpreload 0`：讓整天的時間戳從 0 開始、連續不斷。
  - AAC 編碼器開頭會補 1024 個 sample（64ms），所以加 `atrim=end=dur-0.064,asetpts=PTS+0.064/TB`，讓每段音軌剛好落在 `[off, off+dur]`。不加的話，每段音軌會和上一段重疊 64ms，第一段還會出現負時間戳。
  - 用 request context 執行，客戶端取消請求（例如快轉到別處）時，ffmpeg 會被終止。
  - 同時最多 `SEG_CONCURRENCY` 個 ffmpeg（`segSem`）。排隊時用 `acquire(r.Context(), …)`，客戶端在排隊中取消就直接放棄、不會再跑。實測 8 個慢速下載同時進來，最多 4 個 ffmpeg；客戶端全部斷線後剩 0 個。
- `GET /api/export?cam=&start=&end=`（unix 秒）：
  - 用 concat demuxer 加每檔的 `inpoint`/`outpoint`（以影片長度為準），`-c copy`。
  - 用 `-f mov -brand mp42` 輸出 `.mp4`，和攝影機原檔同一種結構，音軌保留原始 A-law，完全無損。
  - 起點會落在前一個關鍵幀；中間的空檔會被直接接起來。
  - 匯出結果以 `cam|start|end` 為 key 放在 `exports`，保留 `exportTTL`（10 分鐘）。同一範圍的第二條連線、Range 請求（下載管理員續傳／多連線）都等同一個工作、讀同一個暫存檔，不會重跑 ffmpeg；`http.ServeContent` 處理 Range 與 If-Range（修改時間用工作建立的時間）。
  - 不同範圍同時只跑一個（`exportSem`），再有其他範圍的請求回 429。
  - ffmpeg 不綁請求的 context（30 分鐘逾時）：第一個請求斷線時，等同一範圍的其他請求仍拿得到結果。失敗的工作不保留，下次重跑。過期時從 map 移除並刪檔；正在下載的連線已經開檔，在 Linux 上刪除不影響它讀完。
  - `runExport` 是可替換的函式欄位（正式是 `ffmpegExport`），單元測試用假的匯出驗證暫存、429、Range、過期。
  - 下載檔名：`Content-Disposition` 同時給 `filename="<攝影機ID>_<時間>.mp4"`（ASCII）和 `filename*=UTF-8''<編碼後的顯示名稱>_<時間>.mp4`（RFC 5987，`CAMERA_NAMES` 的中文名稱）。檔名裡的 `/\:*?"<>|` 和控制字元換成 `_`。

### `motion.go`：畫面變動偵測

- 分析只看關鍵幀（約每 3 秒一張）：`nice -n 19 ffmpeg -skip_frame nokey -i 檔 -fps_mode passthrough -vf scale=160:90,format=gray,showinfo -f rawvideo -`。`-fps_mode passthrough` 不能省，不然 ffmpeg 會補重複幀變成每段上千張。每張的時間從 stderr 的 showinfo `pts_time` 取。
- 畫面切成 16×9 格（每格 10×10 像素），和前一張關鍵幀比，像素差超過 18 算變了；每格變了的比例 ≥3% 才存，存成 `(格子編號, 百分比)` 的位元組對。每段的第一張不和上一段比（shortcut，攝影機每段之間本來就有空檔）。
- 判斷在讀取時才做，所以改設定不用重新分析：靈敏度 1～10 對應每格的門檻 `cellThreshold`（40%～3%，預設 5＝12%），忽略的格子不算；沒被忽略的格子有超過 70% 同時變了視為光線整體變化（開關燈、紅外線切換），那張不算。有變動的關鍵幀相隔 ≤10 秒合併成同一個事件，前後各延伸 3 秒。`peak` 是變了最多格的那一張（縮圖用），`cells` 是那張的格數。
- 設定每台一份：`{sensitivity, mask}`，`mask` 是 144 個 `0/1`（`1`＝忽略），預設忽略左上角 4 格（攝影機壓的時間戳）。存在 `/data/motion/settings.json`。
- 分析結果：`/data/motion/<攝影機ID>/<YYYY-MM-DD>.json.gz`，一天一個，內容是 `[{s: 片段開始, k: [{t: 秒, c: 格子}]}]`。寫檔都是先寫暫存檔再 rename。啟動時全部讀進記憶體（約 2.8 萬段幾 MB）。分析失敗的段也記成空結果，不會一直重試。
- `Run`：每 30 秒找索引裡還沒分析的段，最新的排前面（新錄影先有結果，舊錄影慢慢補），`MOTION_WORKERS` 個 worker 並行；補分析時每分鐘存一次檔、印一次進度，跑完再存一次。`analyze` 是可替換的函式欄位（正式是 `ffmpegMotion`），單元測試用假的結果。
- 實測：真實錄影每段 CPU 約 0.43 秒；4 個 worker 每分鐘約 350 段。P620 NVDEC 反而比較慢（每次開解碼器的時間比解 20 張關鍵幀還久），所以只用 CPU。
- `GET /api/cameras/{id}/motion/{date}`：`{enabled, events:[{start, end, peak, cells}], analyzed, total}`，`analyzed`／`total` 是當天已分析／全部的段數，網頁用來顯示「分析中」。`MOTION_ENABLED=false` 時回 `enabled: false`。
- `GET`／`PUT /api/cameras/{id}/motion-settings`：`{sensitivity, mask, cols: 16, rows: 9}`；`PUT` 檢查靈敏度 1～10、`mask` 剛好 144 個 `0/1`，不對回 400。
- `GET /api/motion/status`：`{enabled, analyzed, queued, workers}`。
- `GET /api/thumb/{id}/{unix}.jpg?w=`：那個時間的畫面（寬 64～1280，預設 320）。用索引找到片段，`ffmpeg -ss <段內秒數> -frames:v 1 -vf scale=W:-2 -q:v 5 -f mjpeg`，和 `/seg` 共用 `segSem`，`Cache-Control: private, max-age=86400`。

### `main.go`：路由與驗證

- `GET /api/health`：`{ok, segments, lastScan, auth, exportMaxMinutes, tz}`，網頁用 `auth` 判斷要不要登入、用 `exportMaxMinutes` 先檢查匯出長度、用 `tz` 顯示時間。`tz` 取 `time.Local` 的名稱（`TZ=Asia/Taipei` 時就是 `Asia/Taipei`），沒有名稱時用環境變數 `TZ`，再沒有就是 `UTC`。

- 只有 `GET /`（靜態網頁）和 `GET /api/health` 不需要驗證，其他都要 `Authorization: Bearer <TOKEN>` 或 `?t=<TOKEN>`，用 constant-time 比對。`TOKEN` 留空就全部開放，log 會出現警告。
- `GET /api/cameras`：每台的 `id`、`name`（來自 `CAMERA_NAMES`）、`segments`、`bytes`、`lastWrite`、`firstDay`、`lastDay`。
- `GET /api/cameras/{id}/days`、`GET /api/cameras/{id}/day/{date}`：日期 `YYYY-MM-DD`；當天的資料是 `{date, duration, segments:[{start, dur, off}]}`。
- `/api/health` 的 `lastScan` 在還沒掃描成功過時是 `0`（不是 `time.Time` 零值的西元 1 年）。
- `POST /api/rescan`：同步掃描完才回應，內容和 health 相同。
- `GET /api/smb/status`：用 `pgrep` 看 smbd/nmbd 有沒有在跑，`smbstatus --json` 的結果原樣放在 `status` 欄位；`addrs` 是容器自己的 IPv4（CIDR，`net.InterfaceAddrs`），`listen` 是監聽位址，給狀態頁的「連線方式」用。

### `web/`：網頁

| 檔案 | 內容 |
|---|---|
| `index.html`、`app.js` | 回放頁（首頁） |
| `status.html`、`status.js` | 狀態頁 |
| `common.js` | 兩頁共用：登入框（由 JS 插入 `<dialog>`）、`api()`、`health()`、時間函式（NAS 時區）、`appendOnly()`、顯示用的 `esc()`／`ago()`／`size()` 與 `STALE`（30 分鐘） |
| `style.css` | 兩頁共用的樣式，外觀比照錄影／剪輯軟體。對話框（變動設定、登入）共用 `dialog` 規則：面板色底、圓角、陰影、半透明背景，`button.primary` 白底深字。`html { font-size: clamp(15px, 0.9vw, 18px) }`，回放頁的尺寸全部用 rem（工具列 4rem、時間軌 4.5rem、播放鍵 3.75rem、跳轉鍵 3rem），1080p 與 1440p 看起來比例一致；字型先 Segoe UI（英數），中文依序 Noto Sans TC、Microsoft JhengHei UI、Microsoft JhengHei、PingFang TC；工具列、時間軸、控制列左右都是 2rem，透明的攝影機按鈕用負邊距抵掉內距，讓圖示對齊左緣；工具列按鈕（`.tool`，含狀態頁連結 `<a>`）都是 inline-flex 置中；跳轉鍵的秒數是圖示 SVG 裡的 `<text>`（viewBox 24 裡 6px），跟著圖示一起縮放，永遠在圈內；狀態頁仍是 13px 緊湊字級。顏色都是 `:root` 的 CSS 變數，只用在有意義的地方：橘（`--accent`／`--motion`）＝畫面變動與播放鍵、紅＝播放位置與錯誤、綠／橘點＝攝影機狀態、藍＝匯出範圍。共用元件有狀態頁的頂列（名稱＋回放／狀態分頁）、`.seg` 分段按鈕、`.ghost` 透明按鈕；回放頁用 `body.replay`，狀態頁用 `body.status`；寬度 860px 以下回放頁縮小邊距，跳轉／播放鍵換到控制列第一行 |
| `manifest.json`、`icon-180/192/512.png` | PWA |

#### 回放頁

- 版面（照設計稿）：上方工具列（左：攝影機、日期；右：匯出、變動事件、狀態）＋影片（16:9 圓角框，用 container query `min(100cqw, 100cqh*16/9)` 塞進可用空間，音量／全螢幕疊在右下角）＋時間軌＋控制列（左：範圍；中：−30／−10／播放／+10／+30；右：倍速）。只有圖示的按鈕都有 `title` 與 `aria-label`。攝影機、日期、匯出、變動事件是原生 `popover` 面板（點外面或 Esc 就關，選了攝影機或日期會自動關）。圖示是 `index.html` 裡的 inline SVG `<symbol>`，用 `<use href>` 引用，播放／靜音切換時換 `href`。
- 工具列按鈕：面板開著時對應的按鈕呈選中狀態（`body:has(#xxPop:popover-open)`）；焦點框 2px。狀態點的 title 寫出狀態（「攝影機都有在寫入」或幾台沒寫入），警告時是黃色，和橘色的變動徽章分開；變動徽章是橘底深色字 .625rem、高 1rem，超過 99 顯示「99+」（完整數字在按鈕的 title／aria-label）。
- 攝影機清單（攝影機面板）：`/api/cameras` 每 60 秒更新；每台一行，左邊名稱、右邊「幾分鐘前」最後寫入，超過 30 分鐘變橘色（title 有完整時間）。點了就切換攝影機。攝影機按鈕的 title 是目前攝影機的名稱；狀態按鈕右上角的點，所有攝影機 30 分鐘內有寫入是綠色，否則橘色（title 寫幾台）。
- 月曆（日期面板）：顯示目前日期所在的月份，有錄影的日期是亮字、可以點，沒錄影的變暗停用；今天底下有一條線，選中的日期是白底。上／下個月按鈕只在那個方向還有錄影時可按。下方「前一天／最新／後一天」。工具列的日期按鈕顯示 `12/8 (二)`（全形括號自帶半格空白，任何中文字型都一樣，所以用半形）（`renderCal` 依 `S.date` 算星期）。
- 「最新」（日期面板）：跳到最後一個有錄影的日期，最後一段結尾前 60 秒。
- 時間軸範圍按鈕 10分／1時／6時／24時，和滾輪縮放共用 `setSpan`，目前的範圍會亮起。24 時（`fullDay()`）固定顯示選取那天的 00:00～24:00（`viewStart()` 回傳 `S.dayStart`），紅線跟著播放位置移動，拖曳是拖紅線；其他範圍以播放位置為中心，拖曳是拖時間軸。
- 兩種時間：`real` 是真實 unix 秒，`pos` 是播放清單位置（`video.currentTime`，空檔已壓縮）。`realToPos`／`posToReal` 用 `/api/cameras/{id}/day/{date}` 的 `start`/`off` 做二分搜尋換算。真實時間落在空檔時，往後跳到下一段開頭；`back` 模式則退到上一段結尾。
- 播放：hls.js（`Hls.isSupported()`，iOS 17.1 以上靠 ManagedMediaSource 也走這條），`startPosition` 指定起點。沒有 MSE 才退回原生 HLS，但原生 HLS 不支援 TS 裡的 HEVC，只是最後手段。啟動時用 `isTypeSupported('hvc1…')` 檢查，不支援就提示改用 Chrome／Edge／Safari。
- 時區：所有時間顯示與「當天 00:00」都用 NAS 的時區（`/api/health` 的 `tz`），不依賴瀏覽器時區。`common.js` 用 `Intl.DateTimeFormat(…, {timeZone, hourCycle: 'h23'}).formatToParts` 實作 `ymd(t)`、`hms(t)`（參數都是 unix 秒）、`today()`；`dayStart(date)` 先猜 UTC 午夜，再扣掉那個時刻的時區偏移（算兩次，日光節約切換當天也對）。不認得的時區名稱退回瀏覽器時區。
- 起點：今天，或最後一個有錄影的日期（今天還沒有錄影時），從最後一段結尾前 60 秒開始；其他日期從第一段開始（播完接下一天時也是）。過去的日期播完會接著播下一個有錄影的日期。播到最後一個有錄影日期的最後一段結尾時（過去的日期觸發 `ended`；今天的清單沒有 ENDLIST，只會觸發 `waiting`），`atLatest()` 顯示「已播到最新的錄影」（今天加「新的錄影寫入後會接著播」），再播放或跳轉時自動消失。
- 快速切換：`loadCam`、`loadDay` 先記下這次的攝影機與日期，每個 `await` 之後檢查 `S.cam`／`S.date` 有沒有變，變了就丟掉這次的結果，不會載錯天。`refreshToday` 也一樣。
- 今天的片段：每 60 秒（分頁在背景時不做），或 hls.js 重抓到的 EVENT 清單段數和手上的不同時（`LEVEL_UPDATED`），呼叫 `refreshToday`。`appendOnly(舊, 新)` 檢查是否只在尾端新增（前面每段的 `start`、`off` 都沒變）：是就直接換掉；不是（攝影機斷線後補傳了較早的檔，後面每段的播放位置都變了）就記下目前的真實時間與暫停狀態，用新的片段重新載入播放清單，停在同一個真實時間。
- 快轉佇列：跳轉鍵與方向鍵的 ±10 秒／±30 秒用播放位置計算，空檔不算時間，連按會累加在目標上。超出當天（`skip`）就接到前一個／下一個有錄影的日子，超出的秒數照算（例如 23:59:50 按 +30 秒到隔天 00:00:20），用 `S.near` 的片段把播放位置換成那天的真實時間後 `loadDay`。
- 跨日：`loadDay` 之後 `loadNear()` 預先抓前一個／下一個有錄影的日子（`S.days` 裡的前後一個，中間沒錄影的日子跳過）的片段與變動事件，存在 `S.near.prev`／`S.near.next`，只給時間軸畫圖與跨日跳轉，不載入播放清單。時間軸放開或點一下用 `goReal(r)`：r 在當天就照常跳；過了 24:00 換到下一個有錄影的日子，從 r 開始（r 在那天 00:00 之前就從 00:00 起，沒錄影則第一段）；在 00:00 之前換到前一個有錄影的日子，跳到 r（r 在那天 24:00 之後就到 23:59:59，沒錄影則最後一段結尾，`loadDay(date, r, back)`）。換日期間（`S.loading`）不接受跳轉。換日後 `renderCal` 同步工具列日期與月曆選取，`updateExport` 同步起點／終點的日期顯示（不是這天的加 `12/1 ` 前綴，不補零）。
- 時間軸（Canvas，高 7.5rem）：上方是紅色時間標籤，中間是時間軌（4.5rem），下方是刻度文字（兩端的字不超出畫布）。上下留白壓到最小，讓影片在 16:9 螢幕上盡量大（1920×1080 時影片寬 1377px）。時間軌裡相鄰（間隔 ≤4 像素）的片段合成一塊圓角灰色方塊（#686872，和底色 #1a1a1d 對比約 3:1），空檔露出底色；前一個／下一個有錄影的日子的片段與變動也照畫，時間軸跨日連續；變動事件畫成橘色方塊，寬度＝事件持續時間（最少 3px）。紅線在播放位置（24 時以外固定在中間），標籤是目前播放的 時:分:秒；匯出範圍是半透明藍底，起點／終點畫成朝內的藍色括號，畫在紅線之後，設在播放位置時也看得到；滑鼠停在時間軌上會畫一條直線，離紅線夠遠時上方用深色標籤顯示那個位置的時間。拖曳時只移動畫面（可拖到前一個有錄影日子的開頭～下一個的結尾，24 時只在當天裡），放開才跳過去（超過午夜才換日）；午夜畫一條細的分隔線貫穿時間軌，線的右上方標那天的日期（`dateText`，如 `12/9 (三)`，.8125rem、次要文字色）；左上角固定顯示可見範圍起點的日期，被下一條午夜線的日期擠到時往左推出去；沒移動超過 4px 算點一下，直接跳到點的時間；滾輪或雙指縮放 2 分鐘～24 小時，範圍存在 localStorage。刻度間距都整除 86400，所以會對齊 NAS 時區的午夜（`S.dayStart = dayStart(date)`），間距至少 9rem。尺寸依 `html` 的字級換算（`REM()`）。shortcut: 日光節約切換當天之後的刻度會偏一小時，NAS 用沒有日光節約的時區（Asia/Taipei）不受影響。
- 控制：±10 秒、±30 秒、播放／暫停、1×/2×/4×/8×、時間軸範圍、靜音（自動播放規定必須先靜音）、全螢幕（`#player` 用 `requestFullscreen`，iPhone 用 `video.webkitEnterFullscreen`）。
- 鍵盤：空白鍵、←/→（10 秒）、Shift+←/→（30 秒）、1~4 倍速、F 全螢幕、`,`／`.` 上一個／下一個變動。焦點在輸入框或登入框時不處理；放開空白鍵時取消按鈕的預設動作，避免同時按到有焦點的按鈕。
- 變動（變動事件面板，工具列按鈕上的數字是當天事件數）：`loadDay` 之後呼叫 `loadMotion()`（一樣檢查 `S.cam`／`S.date` 沒變才套用），列出事件：依小時分組（`li.hr` 小標題，捲動時黏在上方），每筆是縮圖（`/api/thumb/…/<peak>.jpg?w=160`，`loading=lazy`）、開始時間、長度；點了 `seekReal(start)`，目前播放所在的事件會亮起。面板打開時（`toggle` 事件）捲到目前播放時間之前最近的事件。面板的標題列（設定鈕、快捷鍵提示、分析進度）固定在上方，清單跟著面板一起捲，只有一層捲軸。還沒分析完顯示「分析中：已分析 / 全部 段」，過去的日期在分析中時每 60 秒重抓；今天跟著 `refreshToday` 重抓。「隱藏微小變動」開關（預設開，存在 localStorage `nvr_hide_tiny`）：只有一張關鍵幀（`end - start` 只有前後各延伸的 3 秒，共 6 秒）且 `cells` ≤ 2 的事件不列出、不畫、不算進徽章數字，也不會被 `,`／`.` 跳到；切換時用手上的 `S.motionData` 重新篩選成 `S.motion`，不重抓也不重新分析，說明列顯示「已隱藏 N 個微小變動」。時間軸上畫成橘色方塊。`,`／`.` 跳到上一個／下一個事件開頭（往前時跳過目前這個開頭 2 秒內的，避免一直停在同一個），當天沒有了就往前一個／下一個有錄影的日子找（`S.near`，一樣依「隱藏微小變動」篩選），再沒有才短暫顯示提示。
- 變動設定（`<dialog id=motionDlg>`）：背景是目前播放時間的縮圖，上面疊 16×9 的格子，點或拖曳（pointer capture）切換忽略，第一格決定這次拖曳是設成忽略還是取消；靈敏度滑桿 1～10，兩端標「低（誤報少）」「高（小動作也抓）」；「全部偵測」清除所有忽略格。存檔 `PUT` 後重抓當天事件，失敗時顯示「設定沒有存成功」。對話框開著時不處理快捷鍵。
- 匯出：「設為起點／終點」取目前的真實時間，在時間軸上標成藍色範圍。檢查終點在起點之後、不超過 `exportMaxMinutes` 才啟用下載連結（不能下載的原因或片段長度顯示在按鈕下方）（`/api/export?...&t=`，檔名用伺服器給的攝影機名稱）。按下載時先送 `HEAD`：伺服器照常合併並暫存結果（10 分鐘），合併完回 200 才用 `location.href` 下載同一個網址（直接拿暫存檔）；失敗依狀態碼顯示原因（404 沒有錄影、429 已有另一段在匯出、400 範圍不正確、其他是伺服器合併失敗），合併期間一直顯示「匯出中」。
- 錯誤訊息都是白話中文並附下一步（重新整理、到狀態頁看 NAS），技術細節只寫到 console：載入失敗、播放失敗（hls.js 的 `details`）、這天讀取失敗、瀏覽器不能播放。
- 登入（`common.js`）：`/api/health` 回 `auth: true` 且 localStorage 沒有密碼時，顯示 `<dialog>` 登入框；任何 API 回 401 也會重新顯示，並標示「密碼錯誤」。密碼存在 localStorage 的 `nvr_token`，API 用 Bearer，播放清單與匯出用 `?t=`（伺服器會把 `t` 附到每段網址）。Esc 不能關掉登入框。
- localStorage：`nvr_token`、`nvr_cam`（上次選的攝影機）、`nvr_span`（時間軸範圍）、`nvr_hide_tiny`（隱藏微小變動）。

#### 狀態頁
- 同時讀 `/api/health`、`/api/cameras`、`/api/smb/status`、`/api/motion/status`，每 30 秒更新一次（分頁在背景時不更新）。
- 版面是一份報告：標題直接寫結論——「一切正常」，或列出問題（「攝影機已經 7 天沒有寫入」／「N 台攝影機超過 30 分鐘沒有寫入」、「Samba 沒有在執行」、「還沒有錄影」），有問題時標題變橘色。標題下一排數字（攝影機台數、錄影片段、佔用空間、錄影日期範圍、變動分析還剩幾段／完成／關閉、上次掃描），上方一條細線，不用方框。
- 攝影機表格：名稱（有取名時附 ID）、最後寫入（幾分鐘前與時間，超過 30 分鐘沒寫入變橘色，攝影機大約每幾分鐘批次上傳一次）、片段數、佔用空間、最早～最新錄影日期。
- 「重新掃描」按鈕呼叫 `POST /api/rescan`，等掃描完才更新。
- Samba：分享名稱、smbd／nmbd 是否執行中（`SMB_ENABLED=false` 顯示已停用），下面是 `smbstatus --json` 的 `sessions` 列表（來源 IP、帳號、協定、連線時間）。攝影機只在上傳時連線，所以常常是空的。
- 從 API 來的文字都先跳脫 HTML 才放進表格。
- 連線方式：`addrs` 裡不在 172.16.0.0/12（docker bridge）的 IP 視為 macvlan 區網 IP，列成 `http://<IP>:<port>`；沒有的話顯示警告。另外固定說明 Tailscale 用 `tailscale serve --bg http://127.0.0.1:8090`，以及為什麼不能用主機 IP:8090。

#### PWA
- `manifest.json`：`display: standalone`、深色主題、192／512 圖示（`any maskable`，圖案在安全範圍內）。iOS 用 `apple-touch-icon`（180）與 `apple-mobile-web-app-capable`。
- 圖示（黑底、白環、紅點）是用映像裡的 ffmpeg `geq` 濾鏡畫的，沒有外部素材。
- 沒有 service worker：影片一定要連 NAS，離線快取沒有意義。Chrome 只有在 HTTPS（或 localhost）下才會當成 App 安裝，用區網的 `http://192.168.50.220:8080` 加到主畫面只會是捷徑；iOS Safari 的「加入主畫面」在 http 下也能全螢幕開啟。要在 Android 裝成真正的 App，可以用 Tailscale 的 HTTPS（`tailscale serve`）。

## compose.yaml

- 直接取代 Dockge 裡現有的 `xiaomi-samba` 堆疊：服務名稱、`container_name: xiaomi-samba`、`hostname`、dperson 的 `command:` 參數、macvlan、IP、掛載 `/storage` 都和原本 dperson/samba 的堆疊相同，只換映像，另外加 `./data`、bridge 和網頁 port。
- 所有值都從 `.env` 來，compose 本身不含密碼與環境相關的值：必填的（`RECORDINGS_HOST_DIR`、`SMB_PASS`、`LAN_PARENT`、`LAN_SUBNET`、`LAN_GATEWAY`、`SMB_IP`）用 `${VAR:?中文說明}`，沒設定時 compose 在解析階段就報錯；其他用 `${VAR:-預設}`（包含 `MOTION_ENABLED`、`MOTION_WORKERS`）。`LAN_SUBNET` 同時是 macvlan 網段和 `hosts allow`。
- `image: ${IMAGE:-boan991707/xiaomi-nvr:latest}`，Dockge 的「更新」會拉新映像重建。`compose.build.yaml` 疊上去時改成 `build: .`、`image: xiaomi-nvr:local`、`pull_policy: build`。
- `lan_macvlan`（母網卡 `LAN_PARENT`，IP `SMB_IP`）：SMB 139/445，以及區網看網頁（`http://<SMB_IP>:8080`）。Debian 主機本身的 smbd 佔用了主機的 139/445，所以 SMB 不能走 bridge 發布。
- `default`（bridge）：只發布 `127.0.0.1:${WEB_PORT}:8080`，給主機上的 `tailscale serve --bg http://127.0.0.1:8090` 代理（同時提供 HTTPS）。
- 不發布到主機的 `0.0.0.0`：區網裝置連主機 port 時，DNAT 保留來源 IP，容器的路由表裡區網網段直接接在 macvlan 網卡上，回覆從 macvlan 送出而不是走回 bridge，形成非對稱路由，連線失敗。主機本機（127.0.0.1）與 tailscale 代理進來的來源是 bridge 閘道，回覆會走回 bridge，沒有這個問題。
- 密碼經 `.env` → compose 插值 → `command:` 字串 → compose 依 shell 規則切參數 → entrypoint 以 `;` 切欄位，所以密碼不能含 `;`、`"`、`\`。`$` 要在 `.env` 用單引號包起來（或寫成 `$$`）；`docker compose config` 的輸出會把 `$` 顯示成 `$$`，實際傳進容器的是單一個 `$`。
- 換映像時 compose 只會沿用新映像有宣告 `VOLUME` 的匿名 volume。dperson/samba 宣告了 `/etc`、`/var/lib/samba` 等匿名 volume，這個映像沒有宣告任何 `VOLUME`，所以不會被掛到新容器上（實測確認）。
- 環境變數模式的變數名稱（`SMB_USER`、`SMB_PASS`、`SMB_SHARE`）和 `.env` 相同；唯一的別名是 `USERID`／`GROUPID` = `PUID`／`PGID`。

## 測試堆疊（`test/compose.test.yaml`）

- 容器名稱 `xiaomi-nvr-test`，專案名稱 `xiaomi-nvr-test`，不用 macvlan（避免和舊容器的 `.220` 衝突）。
- SMB 發布到主機 `1445`/`1139`，網頁發布到 `8091`；錄影掛 `test/work/recordings`（不進 git）。
- 三個測試堆疊的值都放 `test/.env`（範本 `test/.env.example`，不進 git）：`SMB_PASS` 必填，port、hosts allow、帳號、時區等都有預設值（`TEST_*`、`COMPAT_*`、`NETTEST_*`）。
- `SMB_HOSTS_ALLOW` 多放了 `172.16.0.0/12`：經 bridge 進來的連線來源可能是 docker 網段。
- smbclient 預設的最低協定是 SMB2，測 SMB1 時客戶端要加 `--option='client min protocol=NT1'`。
- `gen-fake.sh`：攝影機 `788b2a0c1234`，2026-11-30 23:58~23:59（跨午夜）、2026-12-01 14:00~14:02，空 8 分鐘，再 14:10~14:12，秒數故意有 1 秒誤差。檔案都是 HEVC 無 B 幀、每 4 秒一個關鍵幀、影片 60.13 秒、A-law 音軌 62.28 秒，用 `-f mov -brand mp42` 輸出。每個檔色相不同，每一格畫面都不一樣。`CAM`、`TS` 環境變數可以另做一組資料（預設值不變）；跨日測試用 `CAM=…/788b2a0cxday TS="1796054280 1796054340 1796054401 1796054461 1796263200 1796263260"`（11/30 23:58～24:00、12/1 00:00:01～00:02:01、12/2 沒錄影、12/3 10:00～10:02）。
- `verify.sh`：比對「播放清單位置 → 畫面」是否和「原始檔對應秒數 → 畫面」是同一格（也確認相鄰那一格不同，比對抓得到 1 格的誤差），另外檢查整天時間戳連續、解碼無錯誤、跨午夜、匯出、驗證與參數檢查。ffmpeg 9.1 的 HLS demuxer 在輸入端 `-ss` 不會真的跳過去（連 ffmpeg 自己產生的標準 HLS 也一樣），所以播放清單這邊用輸出端 `-ss`，依時間戳選格。

### 網路驗證堆疊（`test/compose.net.yaml`）

- 和正式部署一樣接 macvlan + bridge。macvlan 用 `external` 加入現有的網路（預設 `xiaomi-samba_lan_macvlan`，可用 `NETTEST_MACVLAN` 改），IP 由 `NETTEST_IP` 指定（必填，放在 `test/.env`，`up`／`down` 都會讀到），所以不會動到那個堆疊本身。
- `NETTEST_BIND=0.0.0.0` 時 port 發布到主機所有介面，用來重現區網連「主機 IP:port」失敗；預設 `127.0.0.1` 是正式設定。SMB 關閉。
- 實測結果：容器路由表是 `default via 172.x（bridge）`、`192.168.50.0/24 dev eth0（macvlan）`。區網連主機 IP:port 逾時，網卡計數顯示請求從 bridge 進（eth1 收 +3）、回覆從 macvlan 出（eth0 送 +4、eth1 送 0）；直接連 macvlan IP:8080 和主機 127.0.0.1 都是 200。

### dperson 相容模式測試堆疊（`test/compose.compat.yaml`）

- 容器 `xiaomi-nvr-compat`，`hostname: XIAOMI-NAS`，`command:` 和正式 `compose.yaml` 相同（`-n -S -p -g ... -u ... -s ...`，帳號、分享名稱、密碼都從 `test/.env` 來）。
- 不用 macvlan：SMB 發布到主機 `2445`/`2139`，網頁 `127.0.0.1:8094`（`COMPAT_*` 可改）；`hosts allow` 多放 `172.16.0.0/12`（經 bridge 進來的來源是 docker 閘道）。錄影 `test/work/storage` → `/storage`。
- `test/work/` 是容器建立的（root 擁有），放假錄影要用容器複製，例如 `docker run --rm -v $PWD/work:/w --entrypoint sh <映像> -c 'cp -a /w/recordings/xiaomi_camera_videos /w/storage/'`。

### 前端時間測試（`test/web-time.test.js`）

- 用 `node:vm` 載入 `app/web/common.js`（給 `document`／`localStorage` 最小替身），檢查 NAS 時區 `Asia/Taipei` 下 `hms`、`ymd`、`dayStart`、午夜前後一秒，`America/New_York` 日光節約切換當天與隔天的 00:00，不認得的時區名稱，以及 `appendOnly`。
- 要在不同的系統時區各跑一次：`TZ=Asia/Tokyo node --test test/web-time.test.js`。Windows 的 Node 不認 IANA 時區名稱（只有 `UTC` 有效），要在 Linux 上跑，例如 `docker run --rm -e TZ=Asia/Tokyo -v $PWD:/w -w /w node:22-alpine node --test test/web-time.test.js`。
- 瀏覽器手動驗證：Chrome DevTools → 右上 ⋮ → More tools → Sensors → Location 選 Tokyo（或自訂 Timezone ID `Asia/Tokyo`），重新整理後頁面時間仍和 NAS 時間一致，和攝影機畫面上壓的時間差在檔名誤差（約 ±5 秒）以內。
