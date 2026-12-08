package main

import (
	"context"
	"crypto/subtle"
	"embed"
	"encoding/json"
	"fmt"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

//go:embed web
var webFS embed.FS

const (
	videosSubdir = "xiaomi_camera_videos"
	dataDir      = "/data"
)

type server struct {
	idx       *Index
	token     string
	names     map[string]string
	exportMax time.Duration
	exportSem chan struct{} // 同時只跑一個匯出
	exportTTL time.Duration // 匯出結果保留多久（同一範圍的 Range／多連線下載直接讀）
	exportMu  sync.Mutex
	exports   map[string]*exportJob // key: cam|start|end
	runExport func(ctx context.Context, list, out string) error
	segSem    chan struct{} // /seg、縮圖同時執行的 ffmpeg 數量上限
	motion    *Motion       // nil = MOTION_ENABLED=false
	tmpDir    string
}

func main() {
	log.SetFlags(0)
	rescan := envDuration("RESCAN_INTERVAL", 2*time.Minute)
	exportMin := envPositiveInt("EXPORT_MAX_MINUTES", 180)
	segMax := envPositiveInt("SEG_CONCURRENCY", 4)
	tmp := filepath.Join(dataDir, "tmp")
	os.RemoveAll(tmp) // 上次沒清掉的匯出暫存
	if err := os.MkdirAll(tmp, 0755); err != nil {
		log.Fatal(err)
	}
	s := &server{
		idx:       NewIndex(filepath.Join(env("RECORDINGS_DIR", "/recordings"), videosSubdir), filepath.Join(dataDir, "index.json")),
		token:     os.Getenv("TOKEN"),
		names:     parseNames(os.Getenv("CAMERA_NAMES")),
		exportMax: time.Duration(exportMin) * time.Minute,
		exportSem: make(chan struct{}, 1),
		exportTTL: 10 * time.Minute,
		exports:   map[string]*exportJob{},
		runExport: ffmpegExport,
		segSem:    make(chan struct{}, segMax),
		tmpDir:    tmp,
	}
	if env("MOTION_ENABLED", "true") == "true" {
		s.motion = NewMotion(filepath.Join(dataDir, "motion"), s.idx, envPositiveInt("MOTION_WORKERS", 2))
		go s.motion.Run(context.Background())
	}
	if s.token == "" {
		log.Printf("警告：TOKEN 沒有設定，網頁與 API 不需要密碼")
	}
	go func() {
		for {
			if err := s.idx.Scan(); err != nil {
				log.Printf("index: 掃描失敗: %v", err)
			}
			time.Sleep(rescan)
		}
	}()

	addr := env("LISTEN", ":8080")
	motionInfo := "關閉"
	if s.motion != nil {
		motionInfo = fmt.Sprintf("%d 個 worker", s.motion.workers)
	}
	log.Printf("影片服務啟動 %s，時區 %s，掃描間隔 %v，片段轉封裝上限 %d，變動偵測 %s", addr, tzName(), rescan, segMax, motionInfo)
	log.Fatal(http.ListenAndServe(addr, s.routes()))
}

func (s *server) routes() http.Handler {
	mux := http.NewServeMux()
	web, _ := fs.Sub(webFS, "web")
	mux.Handle("GET /", http.FileServer(http.FS(web))) // 靜態頁不驗證，登入在前端
	mux.HandleFunc("GET /api/health", s.health)

	api := func(pattern string, h http.HandlerFunc) { mux.Handle(pattern, s.auth(h)) }
	api("GET /api/cameras", s.cameras)
	api("GET /api/cameras/{id}/days", s.days)
	api("GET /api/cameras/{id}/day/{date}", s.day)
	api("GET /hls/{id}/{file}", s.playlist)
	api("GET /seg/{id}/{file}", s.segment)
	api("GET /api/export", s.export)
	api("POST /api/rescan", s.rescan)
	api("GET /api/smb/status", s.smbStatus)
	api("GET /api/cameras/{id}/motion/{date}", s.motionDay)
	api("GET /api/cameras/{id}/motion-settings", s.motionSettings)
	api("PUT /api/cameras/{id}/motion-settings", s.motionSettings)
	api("GET /api/motion/status", s.motionStatus)
	api("GET /api/thumb/{id}/{file}", s.thumb)
	return mux
}

func (s *server) auth(h http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s.token != "" {
			got := r.URL.Query().Get("t")
			if b, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer "); ok {
				got = b
			}
			if subtle.ConstantTimeCompare([]byte(got), []byte(s.token)) != 1 {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
		}
		h.ServeHTTP(w, r)
	})
}

func (s *server) health(w http.ResponseWriter, r *http.Request) {
	s.idx.mu.RLock()
	n, last := 0, s.idx.lastScan
	for _, c := range s.idx.cams {
		n += len(c.segs)
	}
	s.idx.mu.RUnlock()
	writeJSON(w, map[string]any{"ok": true, "segments": n, "lastScan": unixOrZero(last), "auth": s.token != "",
		"exportMaxMinutes": int(s.exportMax.Minutes()), "tz": tzName()})
}

func (s *server) cameras(w http.ResponseWriter, r *http.Request) {
	type cam struct {
		ID        string `json:"id"`
		Name      string `json:"name"`
		Segments  int    `json:"segments"`
		Bytes     int64  `json:"bytes"`
		LastWrite int64  `json:"lastWrite"`
		FirstDay  string `json:"firstDay"`
		LastDay   string `json:"lastDay"`
	}
	s.idx.mu.RLock()
	out := []cam{}
	for id, c := range s.idx.cams {
		x := cam{ID: id, Name: s.names[id], Segments: len(c.segs), Bytes: c.bytes, LastWrite: c.lastWrite}
		if x.Name == "" {
			x.Name = id
		}
		if n := len(c.dayList); n > 0 {
			x.FirstDay, x.LastDay = c.dayList[0], c.dayList[n-1]
		}
		out = append(out, x)
	}
	s.idx.mu.RUnlock()
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	writeJSON(w, out)
}

func (s *server) days(w http.ResponseWriter, r *http.Request) {
	c := s.idx.cam(r.PathValue("id"))
	if c == nil {
		http.NotFound(w, r)
		return
	}
	writeJSON(w, append([]string{}, c.dayList...))
}

func (s *server) day(w http.ResponseWriter, r *http.Request) {
	segs := s.idx.Day(r.PathValue("id"), r.PathValue("date"))
	if len(segs) == 0 {
		http.NotFound(w, r)
		return
	}
	last := segs[len(segs)-1]
	writeJSON(w, map[string]any{"date": r.PathValue("date"), "duration": last.Off + last.Dur, "segments": segs})
}

func (s *server) rescan(w http.ResponseWriter, r *http.Request) {
	if err := s.idx.Scan(); err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	s.health(w, r)
}

func (s *server) smbStatus(w http.ResponseWriter, r *http.Request) {
	running := func(name string) bool { return exec.Command("pgrep", "-x", name).Run() == nil }
	res := map[string]any{
		"enabled": env("SMB_ENABLED", "true") == "true",
		"smbd":    running("smbd"),
		"nmbd":    running("nmbd"),
		"share":   env("SMB_SHARE", "Xiaomi_Backup"),
		"addrs":   ipv4Addrs(), // 狀態頁用來顯示區網該連哪個位址
		"listen":  env("LISTEN", ":8080"),
	}
	if out, err := exec.CommandContext(r.Context(), "smbstatus", "--json").Output(); err == nil {
		res["status"] = json.RawMessage(out)
	}
	writeJSON(w, res)
}

// 容器自己的 IPv4（macvlan 的區網 IP、bridge 的 docker IP），CIDR 格式
func ipv4Addrs() []string {
	out := []string{}
	addrs, _ := net.InterfaceAddrs()
	for _, a := range addrs {
		if n, ok := a.(*net.IPNet); ok && n.IP.To4() != nil && !n.IP.IsLoopback() {
			out = append(out, n.String())
		}
	}
	return out
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	json.NewEncoder(w).Encode(v)
}

func env(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

func envPositiveInt(k string, def int) int {
	v := os.Getenv(k)
	if v == "" {
		return def
	}
	n, err := strconv.Atoi(v)
	if err != nil || n <= 0 {
		log.Fatalf("%s=%q 必須是正整數", k, v)
	}
	return n
}

// 切「一天」用的時區名稱，給前端用 Intl.DateTimeFormat 顯示（不依賴瀏覽器時區）
func tzName() string {
	if n := time.Local.String(); n != "" && n != "Local" {
		return n
	}
	if tz := os.Getenv("TZ"); tz != "" {
		return tz
	}
	return "UTC"
}

func envDuration(k string, def time.Duration) time.Duration {
	v := os.Getenv(k)
	if v == "" {
		return def
	}
	d, err := time.ParseDuration(v)
	if err != nil || d < 10*time.Second {
		log.Fatalf("%s=%q 格式錯誤（例：2m，最少 10s）", k, v)
	}
	return d
}

// "id=名稱;id2=名稱2"
func parseNames(v string) map[string]string {
	m := map[string]string{}
	for _, p := range strings.Split(v, ";") {
		if k, n, ok := strings.Cut(p, "="); ok && strings.TrimSpace(k) != "" {
			m[strings.TrimSpace(k)] = strings.TrimSpace(n)
		}
	}
	return m
}

// 還沒掃描成功過時回 0（time.Time 零值的 Unix() 是西元 1 年）
func unixOrZero(t time.Time) int64 {
	if t.IsZero() {
		return 0
	}
	return t.Unix()
}
