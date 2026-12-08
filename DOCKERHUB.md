# xiaomi-nvr

一個容器包辦小米舊款攝影機（只支援 SMB1）的錄影儲存與回放：

- **SMB1 分享**：攝影機直接寫入；相容 `dperson/samba` 的參數，原本的堆疊只要換 `image:`。
- **影片服務**：掃描錄影，一天一個 HLS 播放清單，無損匯出 mp4。
- **網頁介面**：時間軸、快轉、倍速、匯出、畫面變動偵測（時間軸標記、縮圖清單、可畫忽略區域）、狀態頁，手機可加到主畫面。

完整說明（部署、回復、網路與 Tailscale）：<https://github.com/je991707-star/xiaomi-nvr>

## Tags

| Tag | 內容 |
|---|---|
| `latest` | main 分支最新版 |
| `1.1.0`、`1.1` | 版本號（git tag `v1.1.0`） |

平台：`linux/amd64`。

## compose.yaml

所有值都放 `.env`（範本見 GitHub 的 `.env.example`），compose 不含密碼。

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
    volumes:
      - ${RECORDINGS_HOST_DIR:?請在 .env 設定 RECORDINGS_HOST_DIR}:/storage
      - ./data:/data
    command: >-
      -n -S -p
      -g "ntlm auth = yes"
      -g "hosts allow = ${LAN_SUBNET:?請在 .env 設定 LAN_SUBNET}"
      -g "hosts deny = 0.0.0.0/0"
      -u "${SMB_USER:-xiaomi_cam};${SMB_PASS:?請在 .env 設定 SMB_PASS}"
      -s "${SMB_SHARE:-Xiaomi_Backup};/storage;yes;no;no;${SMB_USER:-xiaomi_cam}"
    networks:
      lan_macvlan:
        ipv4_address: ${SMB_IP:?請在 .env 設定 SMB_IP}
      default: {}
    ports:
      - "127.0.0.1:${WEB_PORT:-8090}:8080"

networks:
  lan_macvlan:
    driver: macvlan
    driver_opts:
      parent: ${LAN_PARENT:?請在 .env 設定 LAN_PARENT}
    ipam:
      config:
        - subnet: ${LAN_SUBNET:?請在 .env 設定 LAN_SUBNET}
          gateway: ${LAN_GATEWAY:?請在 .env 設定 LAN_GATEWAY}
```

- 區網看網頁：`http://<SMB_IP>:8080`。外出：主機執行 `tailscale serve --bg http://127.0.0.1:8090`。
- 不要用「主機 IP:8090」：只綁主機本機，區網經主機轉進來會因非對稱路由連不上。
- 密碼有 `$` 時，`.env` 裡用單引號包起來（`SMB_PASS='ab$cd'`）或寫成 `$$`；不要含 `;`、`"`、`\`。

## 支援的 dperson/samba 參數

`-n`（nmbd）、`-S`（最低 NT1）、`-p`（修正分享最上層擁有者）、`-r`（關回收站）、`-g "設定"`、`-u "帳號;密碼[;UID;群組;GID]"`、`-s "名稱;路徑;browse;readonly;guest;users"`。`USERID`／`GROUPID` 等同 `PUID`／`PGID`。其他參數印警告後略過。沒有參數時改用 `SMB_USER`、`SMB_PASS`、`SMB_SHARE`、`SMB_HOSTS_ALLOW` 等環境變數。
