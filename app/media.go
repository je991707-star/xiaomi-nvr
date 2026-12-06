package main

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"log"
	"math"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// 一天一個播放清單；每個 mp4 一段，EXTINF 用影片軌精確長度，空檔不放進來。
func (s *server) playlist(w http.ResponseWriter, r *http.Request) {
	cam := r.PathValue("id")
	day, ok := strings.CutSuffix(r.PathValue("file"), ".m3u8")
	segs := s.idx.Day(cam, day)
	if !ok || len(segs) == 0 {
		http.NotFound(w, r)
		return
	}
	tq := ""
	if t := r.URL.Query().Get("t"); t != "" {
		tq = "&t=" + url.QueryEscape(t)
	}
	w.Header().Set("Content-Type", "application/vnd.apple.mpegurl")
	w.Header().Set("Cache-Control", "no-store")
	w.Write([]byte(buildPlaylist(cam, segs, tq, day < time.Now().Format("2006-01-02"))))
}

// final=false（今天）時不加 ENDLIST，播放器會定期重抓清單拿到新片段。
func buildPlaylist(cam string, segs []DaySeg, tq string, final bool) string {
	maxDur := 0.0
	for _, s := range segs {
		maxDur = math.Max(maxDur, s.Dur)
	}
	var b strings.Builder
	typ := "EVENT"
	if final {
		typ = "VOD"
	}
	fmt.Fprintf(&b, "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-PLAYLIST-TYPE:%s\n#EXT-X-TARGETDURATION:%d\n#EXT-X-MEDIA-SEQUENCE:0\n", typ, int(math.Ceil(maxDur)))
	for _, s := range segs {
		fmt.Fprintf(&b, "#EXTINF:%.6f,\n/seg/%s/%d.ts?off=%.6f%s\n", s.Dur, url.PathEscape(cam), s.Start, s.Off, tq)
	}
	if final {
		b.WriteString("#EXT-X-ENDLIST\n")
	}
	return b.String()
}

type countWriter struct {
	w http.ResponseWriter
	n int64
}

func (c *countWriter) Write(p []byte) (int, error) {
	n, err := c.w.Write(p)
	c.n += int64(n)
	return n, err
}

// 即時轉封裝：影片 -c copy（HEVC 不重新編碼），A-law 轉 AAC（MPEG-TS / 瀏覽器都不支援 A-law），
// -t 切掉比影片長的音軌，-output_ts_offset 讓整天的時間戳連續。
func (s *server) segment(w http.ResponseWriter, r *http.Request) {
	startStr, ok := strings.CutSuffix(r.PathValue("file"), ".ts")
	start, err := strconv.ParseInt(startStr, 10, 64)
	if !ok || err != nil {
		http.NotFound(w, r)
		return
	}
	seg, ok := s.idx.Find(r.PathValue("id"), start)
	if !ok {
		http.NotFound(w, r)
		return
	}
	off, err := strconv.ParseFloat(r.URL.Query().Get("off"), 64)
	if err != nil || off < 0 || off > 2*86400 {
		http.Error(w, "off 參數錯誤", http.StatusBadRequest)
		return
	}
	cmd := exec.CommandContext(r.Context(), "ffmpeg", "-nostdin", "-v", "error",
		"-i", seg.Path, "-t", ff(seg.Dur),
		"-map", "0:v:0", "-map", "0:a:0?",
		"-c:v", "copy", "-c:a", "aac", "-ar", "16000", "-ac", "1", "-b:a", "32k",
		// AAC 編碼器開頭會補 1024 個 sample（16kHz = 64ms），pts 會比 off 早 64ms、和上一段重疊。
		// 音軌整體往後移 64ms、結尾少 64ms，讓每段音軌剛好落在 [off, off+dur]（音訊晚 64ms，人耳察覺不到）。
		"-af", "atrim=end="+ff(seg.Dur-aacPriming)+",asetpts=PTS+"+ff(aacPriming)+"/TB",
		"-output_ts_offset", ff(off), "-muxdelay", "0", "-muxpreload", "0",
		"-f", "mpegts", "pipe:1")
	var stderr bytes.Buffer
	cw := &countWriter{w: w}
	cmd.Stdout, cmd.Stderr = cw, &stderr
	w.Header().Set("Content-Type", "video/mp2t")
	w.Header().Set("Cache-Control", "private, max-age=86400")
	if err := cmd.Run(); err != nil && r.Context().Err() == nil {
		log.Printf("seg %s: %v %s", seg.Path, err, stderr.String())
		if cw.n == 0 {
			http.Error(w, "轉封裝失敗", http.StatusInternalServerError)
		}
	}
}

const aacPriming = 1024.0 / 16000

func ff(v float64) string { return strconv.FormatFloat(v, 'f', 6, 64) }

// 無損合併匯出：concat demuxer + inpoint/outpoint，-c copy。
// 輸出檔名用 .mp4，音軌維持原始 A-law。
// 起點會落在 inpoint 前一個關鍵幀（小米約每 4 秒一個）；中間的空檔會被直接接起來。
func (s *server) export(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	cam := q.Get("cam")
	start, err1 := strconv.ParseInt(q.Get("start"), 10, 64)
	end, err2 := strconv.ParseInt(q.Get("end"), 10, 64)
	if err1 != nil || err2 != nil || end <= start {
		http.Error(w, "start / end 需為 unix 秒，且 end > start", http.StatusBadRequest)
		return
	}
	if time.Duration(end-start)*time.Second > s.exportMax {
		http.Error(w, fmt.Sprintf("超過單次匯出上限 %v", s.exportMax), http.StatusBadRequest)
		return
	}
	segs := s.idx.Range(cam, start, end)
	if len(segs) == 0 {
		http.Error(w, "這段時間沒有錄影", http.StatusNotFound)
		return
	}
	select {
	case s.exportSem <- struct{}{}:
		defer func() { <-s.exportSem }()
	default:
		http.Error(w, "已有匯出在進行，請稍後再試", http.StatusTooManyRequests)
		return
	}

	id := randHex()
	list := filepath.Join(s.tmpDir, id+".txt")
	out := filepath.Join(s.tmpDir, id+".mp4")
	defer os.Remove(list)
	defer os.Remove(out)
	if err := os.WriteFile(list, []byte(concatList(segs, start, end)), 0600); err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	cmd := exec.CommandContext(r.Context(), "ffmpeg", "-nostdin", "-v", "error",
		"-f", "concat", "-safe", "0", "-i", list,
		"-map", "0:v:0", "-map", "0:a:0?", "-c", "copy", "-movflags", "+faststart",
		// ffmpeg 的 mp4 封裝器不收 A-law；改用 mov 封裝器、mp42 品牌，和攝影機原檔同一種結構
		"-f", "mov", "-brand", "mp42", "-y", out)
	if b, err := cmd.CombinedOutput(); err != nil {
		if r.Context().Err() == nil {
			log.Printf("export: %v %s", err, b)
			http.Error(w, "匯出失敗", http.StatusInternalServerError)
		}
		return
	}
	f, err := os.Open(out)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	defer f.Close()
	name := fmt.Sprintf("%s_%s.mp4", cam, time.Unix(start, 0).Format("20060102-150405"))
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, name))
	http.ServeContent(w, r, name, time.Now(), f)
}

func concatList(segs []Seg, start, end int64) string {
	var b strings.Builder
	b.WriteString("ffconcat version 1.0\n")
	for _, s := range segs {
		in := math.Max(0, float64(start-s.Start))
		outp := math.Min(s.Dur, float64(end-s.Start))
		fmt.Fprintf(&b, "file '%s'\n", strings.ReplaceAll(s.Path, "'", `'\''`))
		if in > 0 {
			fmt.Fprintf(&b, "inpoint %s\n", ff(in))
		}
		fmt.Fprintf(&b, "outpoint %s\n", ff(outp))
	}
	return b.String()
}

func randHex() string {
	b := make([]byte, 8)
	rand.Read(b)
	return hex.EncodeToString(b)
}
