package main

import (
	"encoding/binary"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func box(typ string, parts ...[]byte) []byte {
	n := 8
	for _, p := range parts {
		n += len(p)
	}
	b := make([]byte, 8, n)
	binary.BigEndian.PutUint32(b, uint32(n))
	copy(b[4:], typ)
	for _, p := range parts {
		b = append(b, p...)
	}
	return b
}

// v0 mvhd/mdhd：version+flags, ctime, mtime, timescale, duration
func hdr(ts, dur uint32) []byte {
	b := make([]byte, 24)
	binary.BigEndian.PutUint32(b[12:], ts)
	binary.BigEndian.PutUint32(b[16:], dur)
	return b
}

func hdlr(h string) []byte { b := make([]byte, 24); copy(b[8:], h); return b }

func trak(h string, ts, dur uint32) []byte {
	return box("trak", box("mdia", box("mdhd", hdr(ts, dur)), box("hdlr", hdlr(h))))
}

func TestVideoDurationPrefersVideoTrack(t *testing.T) {
	// 仿小米：音軌 62.28s（mvhd 也是 62.28s），影片軌 60.079467s；moov 放在 mdat 後面
	moov := box("moov", box("mvhd", hdr(1000, 62280)), trak("soun", 8000, 498240), trak("vide", 90000, 5407152))
	file := append(append(box("ftyp", []byte("isom")), box("mdat", make([]byte, 100))...), moov...)
	p := filepath.Join(t.TempDir(), "a.mp4")
	os.WriteFile(p, file, 0644)
	d, err := videoDuration(p)
	if err != nil || d < 60.0794 || d > 60.0795 {
		t.Fatalf("got %v %v, want 60.079467", d, err)
	}

	// 截斷的檔（還在寫）要回錯誤，不能 panic
	os.WriteFile(p, file[:len(file)-10], 0644)
	if _, err := videoDuration(p); err == nil {
		t.Fatal("截斷檔應該回錯誤")
	}
}

func TestScanAndPlaylist(t *testing.T) {
	root := t.TempDir()
	moov := box("moov", box("mvhd", hdr(1000, 62000)), trak("vide", 1000, 60000))
	mp4 := append(box("ftyp", []byte("isom")), moov...)
	old := time.Now().Add(-time.Minute)
	write := func(rel string, mod time.Time) {
		p := filepath.Join(root, rel)
		os.MkdirAll(filepath.Dir(p), 0755)
		os.WriteFile(p, mp4, 0644)
		os.Chtimes(p, mod, mod)
	}
	// 2026-12-06 14:00:00 +08:00 = 1796536800
	write("cam1/2026120614/00M00S_1796536800.mp4", old)
	write("cam1/2026120614/01M00S_1796536860.mp4", old)
	write("cam1/2026120614/10M00S_1796537400.mp4", old)         // 中間空 8 分鐘
	write("cam1/2026120614/11M00S_1796537460.mp4", time.Now()) // 還在寫 → 不收
	write("cam1/2026120614/junk.mp4", old)
	write(".deleted/x/00M00S_1796536800.mp4", old)

	time.Local = time.FixedZone("CST", 8*3600)
	ix := NewIndex(root, filepath.Join(t.TempDir(), "idx.json"))
	if err := ix.Scan(); err != nil {
		t.Fatal(err)
	}
	segs := ix.Day("cam1", "2026-12-06")
	if len(segs) != 3 || len(ix.cams) != 1 {
		t.Fatalf("segs=%d cams=%d", len(segs), len(ix.cams))
	}
	if segs[2].Start != 1796537400 || segs[2].Off != 120 {
		t.Fatalf("第三段 %+v，空檔應壓縮成 off=120", segs[2])
	}
	pl := buildPlaylist("cam1", segs, "&t=x", true)
	for _, want := range []string{"#EXT-X-TARGETDURATION:60", "#EXTINF:60.000000,\n/seg/cam1/1796537400.ts?off=120.000000&t=x", "#EXT-X-ENDLIST"} {
		if !strings.Contains(pl, want) {
			t.Fatalf("播放清單缺 %q:\n%s", want, pl)
		}
	}
	if r := ix.Range("cam1", 1796536830, 1796537410); len(r) != 3 {
		t.Fatalf("Range = %d 段", len(r))
	}
	cl := concatList(ix.Range("cam1", 1796536830, 1796536890), 1796536830, 1796536890)
	if !strings.Contains(cl, "inpoint 30.000000\noutpoint 60.000000") || !strings.Contains(cl, "01M00S_1796536860.mp4'\noutpoint 30.000000") {
		t.Fatalf("concat:\n%s", cl)
	}
	// 第二次掃描走快取
	if err := ix.Scan(); err != nil || len(ix.cache) != 3 {
		t.Fatalf("cache=%d err=%v", len(ix.cache), err)
	}
}
