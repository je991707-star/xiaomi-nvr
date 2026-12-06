#!/bin/sh
# 用真實錄影做唯讀測試（索引長度 vs ffprobe、昨天/今天的播放清單、真實片段接縫）。
# 先另開一個關掉 SMB、唯讀掛載的容器：
#   docker run -d --rm --name xiaomi-nvr-realtest -p 127.0.0.1:8092:8080 -e SMB_ENABLED=false \
#     -v /home/data/xiaomi_backup:/recordings:ro -v <暫存資料夾>:/data <映像>
# 等 log 出現 "index:" 後：
#   docker run --rm --network host -v /home/data/xiaomi_backup:/recordings:ro -v "$PWD/verify-real.sh:/r.sh:ro" --entrypoint sh <映像> /r.sh
B=http://127.0.0.1:8092
CAM=${CAM:-$(ls /recordings/xiaomi_camera_videos | head -1)} # 預設第一台攝影機
echo "== 長度：索引（影片軌 mdhd） vs ffprobe"
for f in $(find /recordings/xiaomi_camera_videos/$CAM -name '*.mp4' -mmin +5 | shuf -n 4); do
  st=$(basename $f .mp4 | cut -d_ -f2); day=$(date -d @$st +%F)
  idx=$(wget -qO- $B/api/cameras/$CAM/day/$day | tr '{' '\n' | grep "\"start\":$st," | sed 's/.*"dur":\([0-9.]*\).*/\1/')
  v=$(ffprobe -v error -select_streams v -show_entries stream=duration -of csv=p=0 $f)
  a=$(ffprobe -v error -show_entries format=duration -of csv=p=0 $f)
  echo "$(basename $f)  索引 $idx  ffprobe影片 $v  整檔(mvhd) $a"
done
Y=$(date -d @$(( $(date +%s) - 86400 )) +%F)
echo "== 昨天 $Y 的播放清單"
wget -qO /tmp/y.m3u8 $B/hls/$CAM/$Y.m3u8; grep -c EXTINF /tmp/y.m3u8; grep -E "TYPE|ENDLIST|TARGET" /tmp/y.m3u8
echo "== 今天的播放清單（EVENT，沒有 ENDLIST）"
wget -qO- $B/hls/$CAM/$(date +%F).m3u8 | grep -E "TYPE|ENDLIST" ; echo "(ENDLIST 數: $(wget -qO- $B/hls/$CAM/$(date +%F).m3u8 | grep -c ENDLIST))"
echo "== 真實片段：連續 3 段轉封裝後的時間戳接縫"
grep '^/seg' /tmp/y.m3u8 | sed -n '600,602p' > /tmp/3
: > /tmp/pts
while read u; do wget -qO /tmp/s.ts "$B$u" && ffprobe -v error -show_entries stream=codec_name -of csv=p=0 /tmp/s.ts | tr '\n' ' ' && ffprobe -v error -select_streams v -show_entries packet=pts_time -of csv=p=0 /tmp/s.ts | tee -a /tmp/pts | awk 'NR==1{f=$1} {l=$1} END{print "第一格", f, "最後一格", l}'; ffprobe -v error -select_streams a -show_entries packet=pts_time -of csv=p=0 /tmp/s.ts | awk 'NR==1{f=$1} {l=$1} END{print "   音軌", f, "~", l}'; done < /tmp/3
awk 'NR>1{d=$1-p; if(d<=0) neg++; if(d>m) m=d} {p=$1} END{print "影格間隔最大", m, "秒，倒退/重疊", neg+0, "次"}' /tmp/pts
