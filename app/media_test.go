package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestContentDisposition(t *testing.T) {
	got := contentDisposition("cam1_20261206-092007.mp4", safeFilename("客廳/前門")+"_20261206-092007.mp4")
	want := `attachment; filename="cam1_20261206-092007.mp4"; filename*=UTF-8''%E5%AE%A2%E5%BB%B3_%E5%89%8D%E9%96%80_20261206-092007.mp4`
	if got != want {
		t.Fatalf("\n got %s\nwant %s", got, want)
	}
}

func TestAcquireRespectsCancel(t *testing.T) {
	sem := make(chan struct{}, 1)
	if !acquire(context.Background(), sem) {
		t.Fatal("有空位應該拿得到")
	}
	ctx, cancel := context.WithCancel(context.Background())
	go func() { time.Sleep(20 * time.Millisecond); cancel() }()
	t0 := time.Now()
	if acquire(ctx, sem) {
		t.Fatal("滿了且已取消，不該拿到")
	}
	if time.Since(t0) > time.Second {
		t.Fatal("取消後沒有馬上放棄排隊")
	}
}

// 匯出暫存：同範圍只跑一次、Range 回 206、其他範圍進行中回 429、過期後刪檔並重跑
func TestExportCache(t *testing.T) {
	root := t.TempDir()
	mp4 := append(box("ftyp", []byte("isom")), box("moov", box("mvhd", hdr(1000, 60000)), trak("vide", 1000, 60000))...)
	old := time.Now().Add(-time.Minute)
	for _, rel := range []string{"cam1/2026120614/00M00S_1796536800.mp4", "cam1/2026120614/01M00S_1796536860.mp4"} {
		p := filepath.Join(root, rel)
		os.MkdirAll(filepath.Dir(p), 0755)
		os.WriteFile(p, mp4, 0644)
		os.Chtimes(p, old, old)
	}
	time.Local = time.FixedZone("CST", 8*3600)
	ix := NewIndex(root, filepath.Join(t.TempDir(), "idx.json"))
	if err := ix.Scan(); err != nil {
		t.Fatal(err)
	}

	var calls atomic.Int32
	release := make(chan struct{})
	s := &server{
		idx: ix, names: map[string]string{"cam1": "客廳"},
		exportMax: time.Hour, exportSem: make(chan struct{}, 1), exportTTL: 300 * time.Millisecond,
		exports: map[string]*exportJob{}, tmpDir: t.TempDir(),
		runExport: func(ctx context.Context, list, out string) error {
			calls.Add(1)
			<-release
			return os.WriteFile(out, []byte(strings.Repeat("x", 1000)), 0644)
		},
	}
	get := func(q string, hdr ...string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("GET", "/api/export?cam=cam1&"+q, nil)
		if len(hdr) == 2 {
			r.Header.Set(hdr[0], hdr[1])
		}
		w := httptest.NewRecorder()
		s.export(w, r)
		return w
	}
	const a = "start=1796536830&end=1796536890"

	// 兩條連線同時要同一範圍：都等同一個工作
	var wg sync.WaitGroup
	res := make([]*httptest.ResponseRecorder, 2)
	for i := range res {
		wg.Add(1)
		go func(i int) { defer wg.Done(); res[i] = get(a) }(i)
	}
	time.Sleep(50 * time.Millisecond)
	if w := get("start=1796536800&end=1796536840"); w.Code != http.StatusTooManyRequests {
		t.Fatalf("其他範圍進行中應回 429，得到 %d", w.Code)
	}
	close(release)
	wg.Wait()
	for i, w := range res {
		if w.Code != 200 || w.Body.Len() != 1000 {
			t.Fatalf("連線 %d：%d，%d bytes", i, w.Code, w.Body.Len())
		}
	}
	if !strings.Contains(res[0].Header().Get("Content-Disposition"), "filename*=UTF-8''%E5%AE%A2%E5%BB%B3_20261206-140030.mp4") {
		t.Fatalf("檔名：%s", res[0].Header().Get("Content-Disposition"))
	}

	// Range 請求直接讀暫存檔，不重跑
	if w := get(a, "Range", "bytes=100-199"); w.Code != http.StatusPartialContent || w.Body.Len() != 100 {
		t.Fatalf("Range：%d，%d bytes", w.Code, w.Body.Len())
	}
	if n := calls.Load(); n != 1 {
		t.Fatalf("同一範圍跑了 %d 次 ffmpeg", n)
	}

	// 過期：檔案刪掉、再要一次會重跑
	time.Sleep(500 * time.Millisecond)
	if left, _ := os.ReadDir(s.tmpDir); len(left) != 0 {
		t.Fatalf("過期後暫存檔沒刪：%v", left)
	}
	if w := get(a); w.Code != 200 || calls.Load() != 2 {
		t.Fatalf("過期後應重跑：%d，calls=%d", w.Code, calls.Load())
	}
}
