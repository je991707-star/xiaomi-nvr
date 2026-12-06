#!/bin/sh
# 階段 2 驗證：播放清單、跨檔快轉落點（逐格比對）、時間戳連續、匯出、驗證。
# 在映像裡跑（有 ffmpeg/ffprobe/wget），用 host 網路連測試容器：
#   docker run --rm --network host -v "$PWD/work/recordings:/recordings:ro" -v "$PWD/verify.sh:/v.sh:ro" \
#     -e TOKEN=... --entrypoint sh <映像> /v.sh
set -u
B=${BASE:-http://127.0.0.1:8091}
T=$TOKEN
CAM=788b2a0c1234
DAY=2026-12-01
PL="$B/hls/$CAM/$DAY.m3u8?t=$T"
pass=0 fail=0
ok() { echo "✅ $*"; pass=$((pass + 1)); }
ng() { echo "❌ $*"; fail=$((fail + 1)); }
check() { if [ "$1" = "$2" ]; then ok "$3（$1）"; else ng "$3：得到 $1，預期 $2"; fi; }
code() { wget -q -S -O /dev/null "$@" 2>&1 | grep -o 'HTTP/1\.[01] [0-9]*' | tail -1 | cut -d' ' -f2; }

echo "== 播放清單"
wget -qO /tmp/pl.m3u8 "$PL" || { ng "抓不到播放清單"; exit 1; }
cat /tmp/pl.m3u8
check "$(grep -c '^#EXTINF' /tmp/pl.m3u8)" 6 "片段數（空檔不在清單裡）"
check "$(grep -c ENDLIST /tmp/pl.m3u8)" 1 "過去的日期是 VOD（有 ENDLIST）"

# 真實時間 → (來源檔, 檔內秒數, 播放清單位置)，資料取自播放清單本身
locate() {
  awk -v r="$1" -F'[/?=&]' '
    /^#EXTINF/ { split($0, a, /[:,]/); d = a[2] }
    /^\/seg\// { s = int($4); o = $6; if (r >= s && r < s + d) { printf "%s %.6f %.6f\n", s, r - s, o + r - s; exit } }' /tmp/pl.m3u8
}
frame() { ffmpeg -nostdin -v error -ss "$2" -i "$1" -frames:v 1 -f rawvideo -pix_fmt gray - | md5sum | cut -c1-32; }
# ffmpeg 9.1 的 HLS demuxer 對 -ss（輸入端）不會真的跳過去（連 ffmpeg 自己產生的標準 HLS 也一樣回第 0 格），
# 所以播放清單改用輸出端 -ss：從頭解碼、取時間戳 >= 目標的第一格，等同 hls.js 依 pts 定位的方式。
hlsframe() { ffmpeg -nostdin -v error -i "$1" -ss "$2" -frames:v 1 -f rawvideo -pix_fmt gray - | md5sum | cut -c1-32; }
src() { find /recordings/xiaomi_camera_videos/$CAM -name "*_$1.mp4"; }

echo "== 快轉落點：從播放清單擷取的畫面要和原始檔同一格（取格中間避免邊界誤差）"
# 14:00:30、14:01:59.5（檔尾）、14:02:01（下一檔開頭）、14:10:00（空檔之後）、14:12:46.7
for r in 1796104830.033 1796104919.533 1796104921.033 1796105400.033 1796105567.733; do
  set -- $(locate "$r")
  a=$(hlsframe "$PL" "$3")
  b=$(frame "$(src "$1")" "$2")
  n=$(frame "$(src "$1")" "$(echo "$2" | awk '{print $1 + 1/15}')") # 下一格，確認比對抓得到 1 格誤差
  hhmmss=$(TZ=Asia/Taipei date -d "@${r%.*}" +%H:%M:%S)
  if [ "$a" = "$b" ] && [ "$a" != "$n" ]; then ok "$hhmmss → 播放位置 $3s，和原始檔 $2s 同一格"; else ng "$hhmmss → 播放位置 $3s 畫面不符"; fi
done

echo "== 整天時間戳連續（跨檔沒有跳動或重疊）"
ffprobe -v error -select_streams v -show_entries packet=pts_time -of csv=p=0 "$PL" > /tmp/pts.txt
awk 'NR > 1 { d = $1 - p; if (d < 0.05 || d > 0.09) bad++ } { p = $1 } END { printf "%d %d %.3f\n", NR, bad + 0, p }' /tmp/pts.txt > /tmp/pts.sum
read frames bad last < /tmp/pts.sum
check "$bad" 0 "相鄰影格間隔異常的數量（共 $frames 格，最後 pts $last）"
check "$(ffprobe -v error -select_streams a -show_entries stream=codec_name -of csv=p=0 "$PL" | head -1)" aac "音軌轉成 AAC"
check "$(ffmpeg -nostdin -v error -i "$PL" -f null - 2>&1 | wc -l)" 0 "整天解碼沒有錯誤"

echo "== 跨午夜：11-30 23:59 的檔歸在 11-30"
check "$(wget -qO- "$B/hls/$CAM/2026-11-30.m3u8?t=$T" | grep -c '^#EXTINF')" 2 "11-30 片段數"

echo "== 匯出 14:00:30 ~ 14:10:30（跨空檔）"
S=1796104830 E=1796105430
wget -qO /tmp/exp.mp4 "$B/api/export?cam=$CAM&start=$S&end=$E&t=$T" || ng "匯出失敗"
ffprobe -v error -show_entries stream=codec_name:format=duration,format_name -of compact /tmp/exp.mp4
check "$(ffprobe -v error -show_entries stream=codec_name -of csv=p=0 /tmp/exp.mp4 | tr '\n' ' ')" "hevc pcm_alaw " "無損（hevc + 原始 A-law）"
# 預期：第一檔從 28s（30s 前的關鍵幀）到結尾 32.13s + 兩個整檔 120.27s + 最後一檔 30s
dur=$(ffprobe -v error -show_entries format=duration -of csv=p=0 /tmp/exp.mp4)
check "$(echo "$dur" | awk '{print ($1 > 182.0 && $1 < 182.8) ? "ok" : $1}')" ok "匯出長度約 182.4s（起點對齊到前一個關鍵幀）"
check "$(frame /tmp/exp.mp4 0)" "$(frame "$(src 1796104800)" 28)" "匯出第一格 = 原始檔 28s 的關鍵幀"

echo "== 驗證與參數檢查"
check "$(code "$B/api/health")" 200 "health 不需要密碼"
check "$(code "$B/api/cameras")" 401 "沒帶密碼"
check "$(code "$B/api/cameras?t=wrong")" 401 "密碼錯誤"
check "$(code --header "Authorization: Bearer $T" "$B/api/cameras")" 200 "Bearer 密碼"
check "$(code "$B/seg/$CAM/1796104800.ts?off=0")" 401 "片段也要密碼"
check "$(code "$B/seg/$CAM/1796104801.ts?off=0&t=$T")" 404 "不存在的片段"
check "$(code "$B/seg/$CAM/1796104800.ts?off=abc&t=$T")" 400 "off 不是數字"
check "$(code "$B/api/export?cam=$CAM&start=$E&end=$S&t=$T")" 400 "匯出 end <= start"
check "$(code "$B/api/export?cam=$CAM&start=$S&end=$((S + 181 * 60))&t=$T")" 400 "匯出超過 180 分鐘"
check "$(code "$B/api/export?cam=$CAM&start=1700000000&end=1700000060&t=$T")" 404 "匯出沒有錄影的時段"
check "$(code "$B/hls/../../etc/passwd?t=$T")" 404 "路徑穿越"

echo
echo "通過 $pass 項，失敗 $fail 項"
[ "$fail" = 0 ]
