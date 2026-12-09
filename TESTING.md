# 測試紀錄

測試環境：NAS（Debian 13、Docker 29、Xeon E3-1231v3），映像基底 Alpine 3.25（Samba 4.23.10、ffmpeg 9.1、s6-overlay 3.2）。

- 測試堆疊 `test/compose.test.yaml`（容器 `xiaomi-nvr-test`）：沒有用 macvlan，SMB 發布在 1445/1139、網頁在 8091，錄影用 `test/gen-fake.sh` 產生的假檔。
- 真實錄影：另外開一個關掉 SMB 的容器，錄影用唯讀方式（`:ro`）掛載，對 `/home/data/xiaomi_backup` 沒有任何寫入。
- 正式堆疊（macvlan `.220`）沒有建立，舊的 `xiaomi-samba` 容器沒有動過。

## 有測的項目

### SMB1（Samba + s6）
| 項目 | 結果 |
|---|---|
| 從容器內用 NT1 寫入、讀取、刪除 | ✅ |
| 從容器外（經 1445）用 NT1 + NTLMv1、不用 SPNEGO 登入 | ✅ `smbstatus` 顯示協定 NT1 |
| 錯誤密碼、guest 登入 | ✅ 都被拒絕 |
| 新檔案擁有者與權限 | ✅ 1001:1001，檔案 664、資料夾 775 |
| `hosts allow` 以外的來源（docker bridge 網段） | ✅ 被拒絕 |
| `SMB_ENABLED=false` | ✅ smbd／nmbd 沒有啟動，影片服務照常 |
| 缺 `SMB_PASS` | ✅ 容器直接停止；compose 沒有 `.env` 時也會在解析階段就報錯 |

### dperson 相容模式（`test/compose.compat.yaml`，參數和正式 xiaomi-samba 堆疊相同）
| 項目 | 結果 |
|---|---|
| 參數解析與啟動摘要 | ✅ 使用者、分享、MYGROUP、netbios XIAOMI-NAS、NT1、nmbd、-p、回收站、`-g` 都正確印出，密碼顯示 `***` |
| testparm | ✅ `workgroup = MYGROUP`、`server min protocol = NT1`、`ntlm auth = ntlmv1-permitted`、`force user = smbuser`／`force group = smb`、回收站設定、hosts allow/deny、分享 `valid users = xiaomi_cam` 與 veto files |
| 密碼暫存檔 | ✅ 啟動後 `/etc/xiaomi-nvr/users` 已刪除 |
| 從主機經 2445 用 SMB1 + NTLMv1、不用 SPNEGO 登入、建資料夾、寫檔 | ✅ `smbstatus` 顯示協定 NT1 |
| 新檔案擁有者 | ✅ 1001:1001，檔案 664、資料夾 775（登入帳號 xiaomi_cam 是 uid 1000，靠 force user/group） |
| `-p` | ✅ `/storage` 是 1001:1001、775 |
| 刪除走回收站 | ✅ 檔案移到 `/storage/.deleted/smbtest/hello.txt` |
| 錯誤密碼 | ✅ `NT_STATUS_LOGON_FAILURE` |
| 影片服務讀 `-s` 的路徑 | ✅ `/api/cameras` 列出 `/storage` 底下的攝影機與 8 段錄影 |
| `-r`、沒有 `-n`、不認得的 `-x`、`-w GRP`、格式錯的 `-s`、同時有 `SMB_*` | ✅ 沒有回收站設定、nmbd 沒跑、各印一行警告／說明，容器照常啟動；省略 browse/readonly/guest 時照 dperson 預設，沒給 `-S` 時最低協定 SMB2 |
| 環境變數模式（沒有參數）`verify.sh` | ✅ 25/25 |

### `.env` 設定
| 項目 | 結果 |
|---|---|
| 沒有 `.env` 時 `docker compose config` | ✅ 解析階段就報錯：`required variable RECORDINGS_HOST_DIR is missing a value: 請在 .env 設定 RECORDINGS_HOST_DIR（主機上的錄影資料夾）` |
| 用 `.env.example` 的值（密碼換假值）展開 `compose.yaml` | ✅ 映像、hostname、`/home/data/xiaomi_backup:/storage`、`127.0.0.1:8090:8080`、macvlan `enp3s0` `192.168.50.0/24` `.220`、環境變數都正確 |
| 和現有 xiaomi-samba 堆疊（`/opt/stacks/xiaomi-samba/docker-compose.yml`，唯讀比對、密碼遮掉）比較 | ✅ `command` 參數完全相同，`container_name`、`hostname`、掛載、IP 也相同 |
| `compose.yaml` + `compose.build.yaml` | ✅ `build: .`、`image: xiaomi-nvr:local`、`pull_policy: build` |
| 三個測試堆疊用 `test/.env` 解析 | ✅ `config -q` 都通過 |
| 密碼含 `$`：`.env` 寫 `SMB_PASS='Te$t9abc'` | ✅ 用 `Te$t9abc` 登入成功，`Te$$t9abc`、`Te` 都失敗（沒有被展開或截斷） |
| 啟動摘要（兩種模式） | ✅ 印出帳號、分享、允許來源、錄影資料夾、擁有者、時區、攝影機名稱、掃描間隔等，密碼與 TOKEN 都是 `***` |
| 換映像時 dperson 的匿名 volume（`/etc`、`/var/lib/samba` 等） | ✅ 用拋棄式專案先跑 dperson/samba、再換成這個映像 `up -d`：新容器沒有任何掛載，正常啟動 |
| 環境變數模式 `verify.sh` | ✅ 25/25 |

### 建置與 CI
| 項目 | 結果 |
|---|---|
| actionlint 檢查 `.github/workflows/docker.yml` | ✅ 沒有問題 |
| 沒有 `.env` 用 buildx 建 `linux/amd64` | ✅ `go test` 通過，執行檔是 x86-64 ELF |
| `linux/arm64` 的 Go 編譯階段（交叉編譯，不用 QEMU） | ✅ 執行檔 ELF `e_machine` = AArch64 |
| CI 的前端時間測試（Asia/Tokyo、America/Los_Angeles、UTC） | ✅ 都 4/4 |
| `DOCKERHUB.md` 大小、簡介長度 | ✅ 2751 bytes（上限 25000）、90 bytes（上限 100） |
| GitHub Actions 實際執行（push 到 main） | ✅ 所有步驟成功，推出 `boan991707/xiaomi-nvr:latest`（amd64），映像 label 的 revision 是推送的 commit；Docker Hub 的簡介與說明頁和 `DOCKERHUB.md` 一致 |
| `DOCKERHUB_USERNAME` 尾端多換行 | ✅ 重現過：metadata-action 產生無效 tag `/xiaomi-nvr:latest`、build-push 失敗；加上去空白步驟後不受影響 |

### 影片服務（`test/verify.sh` 25 項全部通過）
| 項目 | 結果 |
|---|---|
| 播放清單：片段數、空檔不放進清單、過去的日期是 VOD、跨午夜的檔歸在開始那天 | ✅ |
| 5 個快轉落點（檔中間、檔尾、下一檔開頭、空檔之後），從播放清單擷取的畫面和原始檔逐格比對 | ✅ 都是同一格，比對方式抓得到 1 格的誤差 |
| 整天時間戳連續、沒有重疊；整天解碼沒有錯誤；聲音轉成 AAC | ✅ |
| 跨空檔匯出：仍是 HEVC + A-law（無損）、長度、第一格是前一個關鍵幀 | ✅ |
| 驗證與參數錯誤：沒帶或帶錯 TOKEN、Bearer、片段不存在、參數錯誤、超過上限、沒錄影的時段、路徑穿越 | ✅ 都回正確的狀態碼 |
| Go 單元測試（mp4 長度解析、掃描、播放清單、匯出清單、快取） | ✅ 每次建置映像都會跑 |

**真實錄影**（約 2.48 萬段、62 GB）：
- 抽 4 個檔，索引的長度和 ffprobe 的影片軌長度完全一致。
- 昨天的清單 1,438 段（VOD），今天的清單是 EVENT。
- 連續 3 段真實片段，接縫處剛好間隔一格，沒有重疊。
- 冷掃描 4 分 15 秒，有快取之後約 0.1 秒，記憶體 29 MB。

### 網頁（內建 Chromium 瀏覽器，經 SSH 通道連到 NAS）
| 項目 | 結果 |
|---|---|
| 播放真實 HEVC 1920×1088（今天的 EVENT 清單） | ✅ 頁面時間和畫面上攝影機壓的時間一致（21:11:06） |
| 連續送 5 個快轉目標 | ✅ 實際只跳 2 次，0.85 秒內落在最後一個目標 |
| 時間軸拖曳、點一下、滾輪縮放 | ✅ 每次操作只跳一次 |
| 鍵盤：空白鍵、1～4、←/→、Shift+←/→ | ✅ |
| 點到空檔、從空檔後往回跳、播完自動接下一天 | ✅ |
| 前一天／後一天、日期範圍 | ✅ |
| 匯出真實錄影 2.5 分鐘 | ✅ 9.4 MB、`ftypmp42`、檔名正確 |
| 登入：沒存密碼時跳出登入框、錯誤密碼、正確密碼（片段網址帶 `t`） | ✅ |
| 狀態頁：攝影機最後寫入（綠色正常、⚠ 超過 30 分鐘）、佔用空間、日期範圍、索引、重新掃描 | ✅ |
| 狀態頁：smbd／nmbd 狀態、SMB1 連線列表（容器內 smbclient 模擬一條連線）、Samba 停用時的顯示 | ✅ |
| 手機尺寸（375px）版面 | ✅ |
| manifest、圖示可以讀取 | ✅ |
| 回放頁照設計稿改版：1440×1024 根字級 15px（工具列 60px、播放鍵 56px、跳轉鍵 45px）、1920×1080 根字級 17.28px（工具列 69px、播放鍵 65px），兩種都不用捲動 | ✅ |
| critique 修正後：開頁停在最新錄影（12/8 23:23）、變動清單依小時分組（22 組）且打開時捲到目前時間、設定對話框恢復樣式、沒有錄影的範圍匯出顯示「匯出失敗：這段時間沒有錄影」、有錄影的範圍 `HEAD` 回 200 `video/mp4`、1920×1080 影片寬 1327→1377px、跳轉鍵數字與徽章 12.96px | ✅ |
| 改版後：±10／±30 按鈕與 ←/→、Shift+←/→ 跳的秒數、點時間軸 75% 處跳 +15 分（範圍 1 小時）、選日期後面板自動關、工具列日期顯示 `12/7（一）`、攝影機／日期／匯出／變動事件面板、只有圖示的按鈕都有 title 與 aria-label | ✅ |
| 第二次 critique 修正：24 時固定 00:00～24:00（`viewStart()` = 當天 00:00）、1 時仍以播放位置為中心；播到 12/8 最後一段結尾顯示「已播到最新的錄影」，跳轉後消失；匯出起點設在播放位置時藍色括號在紅線上方可見；「隱藏微小變動」12/8 由 599 筆變 498 筆（藏 101 筆，說明列「已隱藏 101 個微小變動」），切換即時生效、localStorage `nvr_hide_tiny` 記住 | ✅ |
| 2560×1440／1920×1080 跑版修正（對照設計稿）：跳轉鍵秒數在圈內、變動徽章三位數顯示「99+」、日期 `12/9 (三)` 沒有多餘空白、相機圖示與時間軸／控制列左緣對齊（36px）、狀態圖示垂直置中、有錄影的灰和空檔一眼分得出來 | ✅ |

### 網路（macvlan + bridge，`test/compose.net.yaml`，測試 IP 192.168.50.221）
| 項目 | 結果 |
|---|---|
| 容器路由表 | 192.168.50.0/24 接在 macvlan，預設路由走 bridge |
| 區網（192.168.50.109）→ 主機 IP:port（port 綁 0.0.0.0） | ❌ 逾時（重現問題）：請求從 bridge 進、回覆從 macvlan 出 |
| 區網 → macvlan IP:8080 | ✅ 200 |
| 主機 → 127.0.0.1:port（`tailscale serve` 走的路徑） | ✅ 200 |
| 改成只綁 127.0.0.1 後 | ✅ `docker port` 只有 127.0.0.1；macvlan IP 與本機仍正常 |
| 狀態頁「連線方式」 | ✅ 列出 `http://192.168.50.221:8080`，並說明 Tailscale 與不能用主機 IP:8090 的原因 |

### 時區、競態、並發與匯出
| 項目 | 結果 |
|---|---|
| Go 單元測試：中文檔名（RFC 5987）、排隊時取消、匯出暫存（兩條連線只跑一次、其他範圍 429、Range 206、過期刪檔後重跑） | ✅ |
| 前端時間測試，系統時區 Asia/Tokyo、America/Los_Angeles、Europe/London、UTC、Asia/Taipei 各跑一次 | ✅ 都 4/4；舊寫法（`getHours()`）在這幾個時區分別顯示 10、17、1、1、9 點 |
| `verify.sh`（假錄影 25 項） | ✅ 25/25 |
| `/seg`：8 個慢速下載同時進來 | ✅ 同時最多 4 個 ffmpeg；客戶端全部斷線後剩 0 個 |
| 匯出真實錄影 5 分鐘：兩條連線同時下載 | ✅ 大小與內容相同，暫存資料夾只有 1 個檔 |
| 匯出 Range `bytes=1000-1999` | ✅ 206，內容和完整檔的同一段相同 |
| 匯出檔名（`CAMERA_NAMES=7811dc17fc2a=客廳`） | ✅ `filename*=UTF-8''%E5%AE%A2%E5%BB%B3_…`，網頁的下載連結改用伺服器給的檔名 |
| 快速切換日期：先切的那天回應延遲 1.5 秒 | ✅ 最後停在後切的那天（日期、片段、播放清單都是那天） |
| 補傳舊檔：模擬今天的清單中間少一段，再還原 | ✅ 偵測到不是只在尾端新增，重新載入播放清單，真實時間維持（差 2.85 秒＝等待期間的播放時間），繼續播放 |

### 變動偵測
| 項目 | 結果 |
|---|---|
| Go 單元測試：逐格比對、合併事件與前後延伸、忽略格與靈敏度、光線整體變化排除、設定驗證、分析結果寫檔後重新載入 | ✅ |
| 假錄影 8 段（含移動方塊） | ✅ 1 秒分析完，兩個事件，`.json.gz` 寫入，縮圖 200 `image/jpeg` |
| 真實錄影唯讀（27,863 段，`MOTION_WORKERS=4`） | ✅ 每分鐘約 350 段，全部約 80 分鐘；CPU 是 nice 19 |
| 真實錄影抽樣看縮圖 | ✅ 貓在動的時段都有抓到；沒有貓的時段被觸發的格子集中在右上角窗外光線和左側被風吹動的窗簾，是真的畫面變化，用忽略格可以排除 |
| 夜間紅外線畫面 | ✅ 抽樣的晚上時段每次只觸發 2～6 格，沒有整片雜訊 |
| 網頁：拖曳畫忽略格、存檔後事件重算、靈敏度 11 被拒絕（400）、上一個／下一個變動、最後一個之後顯示「後面沒有變動了」、狀態頁剩餘段數 | ✅ |

CPU 與 GPU 比較（48 段真實錄影，只解關鍵幀，`-skip_frame nokey`）：

| 方式 | 每段 |
|---|---|
| CPU 1 個 | 0.43 秒 |
| CPU 4 個並行 | 0.14 秒 |
| CPU 8 個並行 | 0.11 秒 |
| P620 NVDEC 1 個 | 0.50 秒 |
| P620 NVDEC 4 個並行 | 0.24 秒 |

每段只有約 20 張關鍵幀，GPU 每次開 NVDEC 的時間比解碼本身還久，而且需要換成 glibc 的映像，所以用 CPU。

## 沒測到的項目

- **瀏覽器時區實際設成東京**：內建瀏覽器不能改時區，改用 Node 在不同系統時區跑同一份 `common.js` 驗證；Chrome DevTools 的手動方法寫在 `Readme_Architecture.md`。
- **快速切換攝影機**：只有一台攝影機，和切日期是同一套檢查。

- **`tailscale serve` 實際代理與外出連線**：不改主機的 Tailscale 設定，只驗證了它會連的 `127.0.0.1` 路徑。

- **`v*` tag 發布版本號**：還沒打過 tag，`1.1.0`／`1.1` 這類 tag 還沒實際產生過。
- **arm64 完整映像**：NAS 沒有 QEMU（不改主機設定），最後一段 `apk add` 沒有在 arm64 跑過，CI 開了 `PLATFORMS` 才會實際建。
- **`.env` 用 `$$` 寫法**：只測了單引號；`$$` 是 compose 文件寫明的跳脫方式，沒有實測。
- **用正式 `compose.yaml` 實際起容器**：`container_name: xiaomi-samba` 和 IP `.220` 會和正在運作的堆疊衝突，只做了 `config` 展開比對；執行行為由相容模式測試堆疊驗證。
- **相容模式接 macvlan 與真攝影機**：只在 bridge 上用 smbclient 模擬，Dockge 換掉 xiaomi-samba yaml 後要確認攝影機寫得進去、回收站與舊的 `.deleted/` 共存。
- **相容模式的 `-u` 帶 UID／群組／GID**：程式有處理，但沒有實測。
- **macvlan `.220` 與真攝影機寫入**：要先停舊容器，留給搬家時確認（README 第 2 節）。nmbd 廣播也一樣。
- **VLC／ffplay 手動播放**：NAS 和這台電腦上都沒有。ffmpeg 9.1 讀 HLS 時，輸入端的 `-ss` 不會真的跳過去，所以快轉準確度改用逐格比對和瀏覽器實測來驗證。
- **全螢幕**：內建瀏覽器擋掉了，按下去沒有反應也沒有錯誤，需要在一般的 Chrome／Edge 確認。
- **手機實機**：iPhone（hls.js + ManagedMediaSource）、Android、加到主畫面都還沒測。
- **Firefox**：預期不支援 HEVC，頁面會提示改用其他瀏覽器。
- **8x 長時間播放的順暢度**、多人同時觀看的負載。
- **變動偵測的漏抓**：只用關鍵幀（約每 3 秒一張），1～2 秒內一閃而過的動作可能抓不到；沒有逐段人工核對。
- **多台攝影機同時補分析**：只有一台攝影機。
