#!/bin/sh
# 產生仿小米的假錄影：HEVC(hvc1) 15fps、每 4 秒一個關鍵幀、影片 60.067s；
# A-law 8kHz 音軌 62.28s（比影片長，和真機一樣）。每個檔色相不同，畫面每格都不一樣，方便比對快轉落點。
# 用法（在 test/ 底下）：
#   docker run --rm -v "$PWD/work/recordings:/recordings" -v "$PWD/gen-fake.sh:/gen.sh:ro" --entrypoint sh <映像> /gen.sh
# 另做一組資料：-e CAM=/recordings/xiaomi_camera_videos/<id> -e TS="<unix 秒> ..."（例如跨日測試）
set -eu
CAM=${CAM:-/recordings/xiaomi_camera_videos/788b2a0c1234}
i=0
# 2026-11-30 23:58、23:59（跨午夜），2026-12-01 14:00~14:02，空 8 分鐘，14:10~14:12；秒數故意有 1 秒誤差
for ts in ${TS:-1796054280 1796054340 1796104800 1796104860 1796104921 1796105400 1796105460 1796105521}; do
  dir=$CAM/$(TZ=Asia/Taipei date -d "@$ts" +%Y%m%d%H)
  name=$(TZ=Asia/Taipei date -d "@$ts" +%MM%SS)_$ts.mp4
  mkdir -p "$dir"
  ffmpeg -nostdin -v error -y \
    -f lavfi -i "testsrc2=s=640x360:r=15:d=60.0667,hue=h=$((i * 45))" \
    -f lavfi -t 62.28 -i "sine=f=$((300 + i * 100)):r=8000" \
    -c:v libx265 -x265-params keyint=60:min-keyint=60:scenecut=0:bframes=0:log-level=error -tag:v hvc1 \
    -c:a pcm_alaw -ar 8000 -ac 1 -f mov -brand mp42 "$dir/$name"
  touch -d "@$((ts + 61))" "$dir/$name"
  echo "$dir/$name"
  i=$((i + 1))
done
