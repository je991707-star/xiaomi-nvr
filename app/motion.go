package main

// 畫面變動偵測：每段錄影只解碼關鍵幀（約每 3 秒一張），縮成 160x90 灰階，和前一張關鍵幀比較，
// 記下 16x9 每一格裡有多少比例的像素變了。靈敏度和忽略格在讀取時才套用，所以改設定不用重新分析。

import (
	"bufio"
	"bytes"
	"cmp"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	gridW, gridH = 16, 9
	cells        = gridW * gridH
	frameW       = 160 // 分析用的畫面大小，每格 10x10 像素
	frameH       = 90
	pixDiff      = 18 // 灰階差超過這個值才算這個像素變了（縮小時已經平均掉大部分雜訊）
	cellFloor    = 3  // 每格變動像素少於這個數（%）不存，靜止畫面的資料幾乎是空的
	lightingFrac = 0.7
	mergeGap     = 10 // 相鄰兩個有變動的關鍵幀相差不超過幾秒就併成同一個事件
)

// 預設忽略最上面一列的左邊 4 格：小米攝影機自己壓的時間戳，每秒都在變
var defaultMask = func() string {
	b := []byte(strings.Repeat("0", cells))
	for x := 0; x < 4; x++ {
		b[x] = '1'
	}
	return string(b)
}()

// 一張關鍵幀：T 是在片段內的秒數，C 是 (格子編號, 變動像素 %) 成對排列，只存 >= cellFloor 的格子
type motionKF struct {
	T float32 `json:"t"`
	C []byte  `json:"c"`
}

type motionSeg struct {
	Start int64      `json:"s"`
	K     []motionKF `json:"k"`
}

type MotionSettings struct {
	Sensitivity int    `json:"sensitivity"` // 1～10
	Mask        string `json:"mask"`        // 144 個 0/1，1 = 忽略這格，依列由左到右、由上到下
}

type MotionEvent struct {
	Start float64 `json:"start"` // unix 秒
	End   float64 `json:"end"`
	Peak  float64 `json:"peak"`  // 變動最多的那張關鍵幀
	Cells int     `json:"cells"` // 最多同時幾格在變
}

type Motion struct {
	dir     string
	idx     *Index
	workers int
	analyze func(ctx context.Context, path string) ([]motionKF, error)

	mu       sync.Mutex
	data     map[string]map[int64]*motionSeg // cam → start → 結果
	dirty    map[string]bool                 // cam|day 有新資料還沒寫檔
	settings map[string]MotionSettings
	queued   int // 這一輪還沒分析的段數（狀態頁顯示）
	running  int
}

func NewMotion(dir string, idx *Index, workers int) *Motion {
	m := &Motion{dir: dir, idx: idx, workers: workers, analyze: ffmpegMotion,
		data: map[string]map[int64]*motionSeg{}, dirty: map[string]bool{}, settings: map[string]MotionSettings{}}
	if err := os.MkdirAll(dir, 0755); err != nil {
		log.Printf("motion: %v", err)
	}
	m.load()
	return m
}

// 啟動時讀進所有分析結果（每台每天一個 gzip 檔）
func (m *Motion) load() {
	if b, err := os.ReadFile(filepath.Join(m.dir, "settings.json")); err == nil {
		if err := json.Unmarshal(b, &m.settings); err != nil {
			log.Printf("motion: settings.json 損壞，用預設值: %v", err)
		}
	}
	files, _ := filepath.Glob(filepath.Join(m.dir, "*", "*.json.gz"))
	n := 0
	for _, f := range files {
		segs, err := readGz(f)
		if err != nil {
			log.Printf("motion: 略過損壞的 %s: %v", f, err)
			continue
		}
		cam := filepath.Base(filepath.Dir(f))
		if m.data[cam] == nil {
			m.data[cam] = map[int64]*motionSeg{}
		}
		for _, s := range segs {
			m.data[cam][s.Start] = s
			n++
		}
	}
	if n > 0 {
		log.Printf("motion: 讀入 %d 段分析結果", n)
	}
}

func readGz(path string) ([]*motionSeg, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	zr, err := gzip.NewReader(f)
	if err != nil {
		return nil, err
	}
	var segs []*motionSeg
	return segs, json.NewDecoder(zr).Decode(&segs)
}

// Run：每 30 秒找出還沒分析的片段（新的優先），用 workers 個 ffmpeg 分析；有新結果就寫檔
func (m *Motion) Run(ctx context.Context) {
	for {
		m.round(ctx)
		m.flush()
		select {
		case <-ctx.Done():
			return
		case <-time.After(30 * time.Second):
		}
	}
}

func (m *Motion) pending() []struct {
	cam string
	seg Seg
} {
	m.idx.mu.RLock()
	defer m.idx.mu.RUnlock()
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []struct {
		cam string
		seg Seg
	}
	for cam, c := range m.idx.cams {
		for _, s := range c.segs {
			if m.data[cam][s.Start] == nil {
				out = append(out, struct {
					cam string
					seg Seg
				}{cam, s})
			}
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].seg.Start > out[j].seg.Start }) // 新的先做
	return out
}

func (m *Motion) round(ctx context.Context) {
	jobs := m.pending()
	m.mu.Lock()
	m.queued = len(jobs)
	m.mu.Unlock()
	if len(jobs) == 0 {
		return
	}
	ch := make(chan int)
	var wg sync.WaitGroup
	for w := 0; w < m.workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range ch {
				j := jobs[i]
				kf, err := m.analyze(ctx, j.seg.Path)
				if err != nil {
					if ctx.Err() != nil {
						return
					}
					log.Printf("motion: 分析失敗 %s: %v", j.seg.Path, err)
					kf = []motionKF{} // 記成已分析（沒有資料），不要每輪重試
				}
				m.put(j.cam, &motionSeg{Start: j.seg.Start, K: kf})
			}
		}()
	}
	t0, last := time.Now(), time.Now()
	for i := range jobs {
		select {
		case ch <- i:
		case <-ctx.Done():
		}
		if ctx.Err() != nil {
			break
		}
		if time.Since(last) > time.Minute { // 補分析舊錄影時，每分鐘存一次檔、印一次進度
			last = time.Now()
			m.flush()
			log.Printf("motion: 已分析 %d / %d 段", i, len(jobs))
		}
	}
	close(ch)
	wg.Wait()
	if len(jobs) > 1 {
		log.Printf("motion: 分析 %d 段，耗時 %v", len(jobs), time.Since(t0).Round(time.Second))
	}
}

func (m *Motion) put(cam string, s *motionSeg) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.data[cam] == nil {
		m.data[cam] = map[int64]*motionSeg{}
	}
	m.data[cam][s.Start] = s
	m.dirty[cam+"|"+dayOf(s.Start)] = true
	if m.queued > 0 {
		m.queued--
	}
}

// 把有新資料的那幾天整天重寫（寫到暫存檔再改名，寫到一半當掉也不會壞掉）
func (m *Motion) flush() {
	m.mu.Lock()
	var jobs []struct {
		cam, day string
		segs     []*motionSeg
	}
	for k := range m.dirty {
		cam, day, _ := strings.Cut(k, "|")
		var segs []*motionSeg
		for _, s := range m.data[cam] {
			if dayOf(s.Start) == day {
				segs = append(segs, s)
			}
		}
		sort.Slice(segs, func(i, j int) bool { return segs[i].Start < segs[j].Start })
		jobs = append(jobs, struct {
			cam, day string
			segs     []*motionSeg
		}{cam, day, segs})
	}
	m.dirty = map[string]bool{}
	m.mu.Unlock()
	for _, j := range jobs {
		if err := writeGz(filepath.Join(m.dir, j.cam, j.day+".json.gz"), j.segs); err != nil {
			log.Printf("motion: 寫檔失敗: %v", err)
		}
	}
}

func writeGz(path string, v any) error {
	if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
		return err
	}
	var buf bytes.Buffer
	zw := gzip.NewWriter(&buf)
	if err := json.NewEncoder(zw).Encode(v); err != nil {
		return err
	}
	if err := zw.Close(); err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, buf.Bytes(), 0644); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func (m *Motion) Settings(cam string) MotionSettings {
	m.mu.Lock()
	defer m.mu.Unlock()
	s, ok := m.settings[cam]
	if !ok {
		s = MotionSettings{Sensitivity: 5, Mask: defaultMask}
	}
	return s
}

func (m *Motion) SetSettings(cam string, s MotionSettings) error {
	if s.Sensitivity < 1 || s.Sensitivity > 10 {
		return errors.New("sensitivity 要在 1～10")
	}
	if len(s.Mask) != cells || strings.Trim(s.Mask, "01") != "" {
		return fmt.Errorf("mask 要是 %d 個 0/1", cells)
	}
	m.mu.Lock()
	m.settings[cam] = s
	b, _ := json.Marshal(m.settings)
	m.mu.Unlock()
	return writeFileAtomic(filepath.Join(m.dir, "settings.json"), b)
}

func writeFileAtomic(path string, b []byte) error {
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, b, 0644); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

// 靈敏度 1～10 → 一格裡至少幾 % 的像素變了才算這格在動
var cellThreshold = [...]int{0, 40, 30, 22, 16, 12, 9, 7, 5, 4, 3}

// Events：當天的變動事件（只算目前還在索引裡的片段），以及已分析的段數
func (m *Motion) Events(cam string, segs []DaySeg) (events []MotionEvent, analyzed int) {
	st := m.Settings(cam)
	th := byte(cellThreshold[st.Sensitivity])
	open := 0
	for i := 0; i < cells; i++ {
		if st.Mask[i] == '0' {
			open++
		}
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	var cur *MotionEvent
	for _, s := range segs {
		ms := m.data[cam][s.Start]
		if ms == nil {
			continue
		}
		analyzed++
		for _, k := range ms.K {
			n := 0
			for i := 0; i+1 < len(k.C); i += 2 {
				if k.C[i+1] >= th && int(k.C[i]) < cells && st.Mask[k.C[i]] == '0' {
					n++
				}
			}
			if n == 0 || float64(n) > lightingFrac*float64(open) { // 沒有變動，或整個畫面一起變（開關燈、紅外線切換）
				continue
			}
			t := float64(s.Start) + float64(k.T)
			if cur != nil && t-cur.End <= mergeGap {
				cur.End = t
			} else {
				events = append(events, MotionEvent{Start: t, End: t, Peak: t, Cells: n})
				cur = &events[len(events)-1]
				continue
			}
			if n > cur.Cells {
				cur.Cells, cur.Peak = n, t
			}
		}
	}
	// 關鍵幀之間約 3 秒：事件前後各延伸一點，跳過去時才看得到變動的開頭
	for i := range events {
		events[i].Start -= 3
		events[i].End += 3
	}
	return events, analyzed
}

func (m *Motion) Status() (analyzed, queued int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, c := range m.data {
		analyzed += len(c)
	}
	return analyzed, m.queued
}

// ---- 分析：ffmpeg 只解碼關鍵幀，showinfo 印出每張的時間 ----

var ptsRe = regexp.MustCompile(`pts_time:\s*([0-9.]+)`)

func ffmpegMotion(ctx context.Context, path string) ([]motionKF, error) {
	cmd := exec.CommandContext(ctx, "nice", "-n", "19", "ffmpeg", "-v", "info", "-nostats", "-threads", "1",
		"-skip_frame", "nokey", "-i", path, "-an", "-fps_mode", "passthrough",
		"-vf", fmt.Sprintf("scale=%d:%d,format=gray,showinfo", frameW, frameH), "-f", "rawvideo", "-")
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("%v: %s", err, lastLine(stderr.String()))
	}
	var times []float32
	sc := bufio.NewScanner(&stderr)
	for sc.Scan() {
		if mm := ptsRe.FindStringSubmatch(sc.Text()); mm != nil {
			t, _ := strconv.ParseFloat(mm[1], 32)
			times = append(times, float32(t))
		}
	}
	return diffFrames(out, times), nil
}

func lastLine(s string) string {
	s = strings.TrimSpace(s)
	if i := strings.LastIndexByte(s, '\n'); i >= 0 {
		return s[i+1:]
	}
	return s
}

// diffFrames：連續的 160x90 灰階畫面兩兩比較。第一張沒有前一張可比，不產生資料。
// shortcut: 每段的第一張關鍵幀不和上一段的最後一張比，片段剛開始的約 3 秒偵測不到；要補可以讓 worker 依序處理同一台的片段。
func diffFrames(raw []byte, times []float32) []motionKF {
	const size = frameW * frameH
	n := len(raw) / size
	out := []motionKF{}
	for f := 1; f < n; f++ {
		a, b := raw[(f-1)*size:f*size], raw[f*size:(f+1)*size]
		var cnt [cells]int
		for y := 0; y < frameH; y++ {
			for x := 0; x < frameW; x++ {
				d := int(a[y*frameW+x]) - int(b[y*frameW+x])
				if d > pixDiff || d < -pixDiff {
					cnt[(y/(frameH/gridH))*gridW+x/(frameW/gridW)]++
				}
			}
		}
		k := motionKF{}
		if f < len(times) {
			k.T = times[f]
		} else {
			k.T = float32(f) * 3
		}
		for i, c := range cnt {
			if c >= cellFloor { // 每格 100 個像素，所以個數就是 %
				k.C = append(k.C, byte(i), byte(c))
			}
		}
		if len(k.C) > 0 {
			out = append(out, k)
		}
	}
	return out
}

// ---- HTTP ----

// GET /api/cameras/{id}/motion/{date}：當天的變動事件
func (s *server) motionDay(w http.ResponseWriter, r *http.Request) {
	cam := r.PathValue("id")
	segs := s.idx.Day(cam, r.PathValue("date"))
	if s.motion == nil {
		writeJSON(w, map[string]any{"enabled": false, "events": []MotionEvent{}, "analyzed": 0, "total": len(segs)})
		return
	}
	ev, n := s.motion.Events(cam, segs)
	if ev == nil {
		ev = []MotionEvent{}
	}
	writeJSON(w, map[string]any{"enabled": true, "events": ev, "analyzed": n, "total": len(segs)})
}

// GET／PUT /api/cameras/{id}/motion-settings
func (s *server) motionSettings(w http.ResponseWriter, r *http.Request) {
	cam := r.PathValue("id")
	if s.motion == nil || s.idx.cam(cam) == nil {
		http.NotFound(w, r)
		return
	}
	if r.Method == http.MethodPut {
		var st MotionSettings
		if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&st); err != nil {
			http.Error(w, "格式錯誤", http.StatusBadRequest)
			return
		}
		if err := s.motion.SetSettings(cam, st); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
	}
	st := s.motion.Settings(cam)
	writeJSON(w, map[string]any{"sensitivity": st.Sensitivity, "mask": st.Mask, "cols": gridW, "rows": gridH})
}

// GET /api/motion/status：分析進度（狀態頁）
func (s *server) motionStatus(w http.ResponseWriter, r *http.Request) {
	if s.motion == nil {
		writeJSON(w, map[string]any{"enabled": false})
		return
	}
	a, q := s.motion.Status()
	writeJSON(w, map[string]any{"enabled": true, "analyzed": a, "queued": q, "workers": s.motion.workers})
}

// GET /api/thumb/{id}/{t}.jpg?w=320：某個真實時間的畫面（事件縮圖、設定忽略格用的畫面）
func (s *server) thumb(w http.ResponseWriter, r *http.Request) {
	tStr, ok := strings.CutSuffix(r.PathValue("file"), ".jpg")
	t, err := strconv.ParseFloat(tStr, 64)
	if !ok || err != nil {
		http.NotFound(w, r)
		return
	}
	width, _ := strconv.Atoi(r.URL.Query().Get("w"))
	width = max(64, min(1280, cmp.Or(width, 320)))
	var seg Seg
	for _, x := range s.idx.Range(r.PathValue("id"), int64(t)-1, int64(t)+1) {
		if float64(x.Start) <= t {
			seg = x
		}
	}
	if seg.Path == "" {
		http.NotFound(w, r)
		return
	}
	off := max(0, min(t-float64(seg.Start), seg.Dur-0.1))
	if !acquire(r.Context(), s.segSem) {
		return
	}
	defer func() { <-s.segSem }()
	out, err := exec.CommandContext(r.Context(), "ffmpeg", "-nostdin", "-v", "error", "-ss", ff(off), "-i", seg.Path,
		"-frames:v", "1", "-an", "-vf", fmt.Sprintf("scale=%d:-2", width), "-q:v", "5", "-f", "image2", "-c:v", "mjpeg", "pipe:1").Output()
	if err != nil || len(out) == 0 {
		if r.Context().Err() == nil {
			http.Error(w, "擷取畫面失敗", http.StatusInternalServerError)
		}
		return
	}
	w.Header().Set("Content-Type", "image/jpeg")
	w.Header().Set("Cache-Control", "private, max-age=86400")
	w.Write(out)
}
