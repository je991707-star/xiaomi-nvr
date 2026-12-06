package main

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// <MM>M<SS>S_<unix>.mp4
var fileRe = regexp.MustCompile(`^\d{2}M\d{2}S_(\d{9,11})\.mp4$`)

const writingGrace = 20 * time.Second // 修改時間在這之內視為攝影機還在寫

type Seg struct {
	Start int64   `json:"start"` // unix 秒，取自檔名
	Dur   float64 `json:"dur"`   // 影片軌長度（秒）
	Path  string  `json:"-"`
}

type DaySeg struct {
	Seg
	Off float64 `json:"off"` // 在當天播放清單（空檔已壓縮）中的位置
}

type camData struct {
	segs      []Seg               // 依 Start 排序
	days      map[string][]Seg    // 本地日期 → 片段
	dayList   []string            // 排序後的日期
	bytes     int64
	lastWrite int64 // 最新檔案修改時間（含還在寫入的）
}

type cacheEntry struct {
	Size int64   `json:"s"`
	Mod  int64   `json:"m"`
	Dur  float64 `json:"d"` // 0 = 解析失敗，不放進索引
}

type Index struct {
	root, cacheFile string

	scanMu sync.Mutex // Scan 不重疊
	cache  map[string]cacheEntry

	mu       sync.RWMutex
	cams     map[string]*camData
	lastScan time.Time
}

func NewIndex(root, cacheFile string) *Index {
	ix := &Index{root: root, cacheFile: cacheFile, cache: map[string]cacheEntry{}, cams: map[string]*camData{}}
	if b, err := os.ReadFile(cacheFile); err == nil {
		if err := json.Unmarshal(b, &ix.cache); err != nil {
			log.Printf("index: 快取檔損壞，重建: %v", err)
			ix.cache = map[string]cacheEntry{}
		}
	}
	return ix
}

func (ix *Index) Scan() error {
	ix.scanMu.Lock()
	defer ix.scanMu.Unlock()
	t0 := time.Now()
	camDirs, err := os.ReadDir(ix.root)
	if err != nil {
		return err
	}
	newCache := make(map[string]cacheEntry, len(ix.cache))
	cams := map[string]*camData{}
	parsed, total := 0, 0
	for _, cd := range camDirs {
		if !cd.IsDir() || strings.HasPrefix(cd.Name(), ".") {
			continue
		}
		c := &camData{days: map[string][]Seg{}}
		camPath := filepath.Join(ix.root, cd.Name())
		hours, err := os.ReadDir(camPath)
		if err != nil {
			log.Printf("index: %v", err)
			continue
		}
		for _, h := range hours {
			if !h.IsDir() {
				continue
			}
			hourPath := filepath.Join(camPath, h.Name())
			files, err := os.ReadDir(hourPath)
			if err != nil {
				log.Printf("index: %v", err)
				continue
			}
			for _, f := range files {
				m := fileRe.FindStringSubmatch(f.Name())
				if m == nil {
					continue
				}
				fi, err := f.Info()
				if err != nil {
					continue
				}
				c.bytes += fi.Size()
				mod := fi.ModTime()
				if mod.Unix() > c.lastWrite {
					c.lastWrite = mod.Unix()
				}
				if t0.Sub(mod) < writingGrace {
					continue
				}
				p := filepath.Join(hourPath, f.Name())
				e, ok := ix.cache[p]
				if !ok || e.Size != fi.Size() || e.Mod != mod.UnixNano() {
					d, err := videoDuration(p)
					if err != nil {
						log.Printf("index: 無法解析 %s: %v", p, err)
					}
					e = cacheEntry{Size: fi.Size(), Mod: mod.UnixNano(), Dur: d}
					parsed++
				}
				newCache[p] = e
				if e.Dur <= 0 {
					continue
				}
				start, _ := strconv.ParseInt(m[1], 10, 64)
				c.segs = append(c.segs, Seg{Start: start, Dur: e.Dur, Path: p})
			}
		}
		sort.Slice(c.segs, func(i, j int) bool { return c.segs[i].Start < c.segs[j].Start })
		c.segs = dedupe(c.segs)
		for _, s := range c.segs {
			d := dayOf(s.Start)
			if c.days[d] == nil {
				c.dayList = append(c.dayList, d)
			}
			c.days[d] = append(c.days[d], s)
		}
		total += len(c.segs)
		cams[cd.Name()] = c
	}

	changed := parsed > 0 || len(newCache) != len(ix.cache)
	ix.cache = newCache
	ix.mu.Lock()
	ix.cams, ix.lastScan = cams, time.Now()
	ix.mu.Unlock()
	if changed {
		if err := ix.saveCache(); err != nil {
			log.Printf("index: 寫入快取失敗: %v", err)
		}
	}
	log.Printf("index: %d 台攝影機、%d 段，新解析 %d 個檔，耗時 %v", len(cams), total, parsed, time.Since(t0).Round(time.Millisecond))
	return nil
}

func dedupe(s []Seg) []Seg {
	out := s[:0]
	for i, x := range s {
		if i > 0 && x.Start == out[len(out)-1].Start {
			continue
		}
		out = append(out, x)
	}
	return out
}

func (ix *Index) saveCache() error {
	b, err := json.Marshal(ix.cache)
	if err != nil {
		return err
	}
	tmp := ix.cacheFile + ".tmp"
	if err := os.WriteFile(tmp, b, 0644); err != nil {
		return err
	}
	return os.Rename(tmp, ix.cacheFile)
}

func dayOf(unix int64) string { return time.Unix(unix, 0).Format("2006-01-02") }

func (ix *Index) cam(id string) *camData {
	ix.mu.RLock()
	defer ix.mu.RUnlock()
	return ix.cams[id]
}

// Day 回傳當天片段與在播放清單中的累積位置。
func (ix *Index) Day(cam, day string) []DaySeg {
	c := ix.cam(cam)
	if c == nil {
		return nil
	}
	segs := c.days[day]
	out := make([]DaySeg, len(segs))
	off := 0.0
	for i, s := range segs {
		out[i] = DaySeg{Seg: s, Off: off}
		off += s.Dur
	}
	return out
}

func (ix *Index) Find(cam string, start int64) (Seg, bool) {
	c := ix.cam(cam)
	if c == nil {
		return Seg{}, false
	}
	i := sort.Search(len(c.segs), func(i int) bool { return c.segs[i].Start >= start })
	if i < len(c.segs) && c.segs[i].Start == start {
		return c.segs[i], true
	}
	return Seg{}, false
}

// Range 回傳和 [start,end) 有重疊的片段。
func (ix *Index) Range(cam string, start, end int64) []Seg {
	c := ix.cam(cam)
	if c == nil {
		return nil
	}
	var out []Seg
	for _, s := range c.segs {
		if float64(s.Start)+s.Dur > float64(start) && s.Start < end {
			out = append(out, s)
		}
	}
	return out
}

// ---- mp4 header 解析：取影片軌 mdhd 的長度（mvhd 是最長那一軌，小米的音軌比影片長約 2 秒）----

const maxMoov = 64 << 20

func videoDuration(path string) (float64, error) {
	f, err := os.Open(path)
	if err != nil {
		return 0, err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return 0, err
	}
	end := st.Size()
	for pos := int64(0); pos+8 <= end; {
		typ, hdr, size, err := readBoxHeader(f, pos, end)
		if err != nil {
			return 0, err
		}
		if typ == "moov" {
			if size-hdr > maxMoov {
				return 0, errors.New("moov 太大")
			}
			buf := make([]byte, size-hdr)
			if _, err := f.ReadAt(buf, pos+hdr); err != nil {
				return 0, err
			}
			return moovDuration(buf)
		}
		pos += size
	}
	return 0, errors.New("找不到 moov（檔案可能還沒寫完）")
}

func readBoxHeader(r io.ReaderAt, pos, end int64) (typ string, hdr, size int64, err error) {
	var b [16]byte
	if _, err = r.ReadAt(b[:8], pos); err != nil {
		return
	}
	size, typ, hdr = int64(binary.BigEndian.Uint32(b[:4])), string(b[4:8]), 8
	switch size {
	case 1:
		if _, err = r.ReadAt(b[8:16], pos+8); err != nil {
			return
		}
		size, hdr = int64(binary.BigEndian.Uint64(b[8:16])), 16
	case 0:
		size = end - pos
	}
	if size < hdr || pos+size > end {
		err = fmt.Errorf("box %q 長度錯誤", typ)
	}
	return
}

// eachBox 走訪 buf 內的子 box。
func eachBox(buf []byte, fn func(typ string, body []byte)) error {
	for len(buf) >= 8 {
		size, typ, hdr := uint64(binary.BigEndian.Uint32(buf)), string(buf[4:8]), uint64(8)
		if size == 1 {
			if len(buf) < 16 {
				return errors.New("box 截斷")
			}
			size, hdr = binary.BigEndian.Uint64(buf[8:]), 16
		} else if size == 0 {
			size = uint64(len(buf))
		}
		if size < hdr || size > uint64(len(buf)) {
			return fmt.Errorf("box %q 長度錯誤", typ)
		}
		fn(typ, buf[hdr:size])
		buf = buf[size:]
	}
	return nil
}

// timescale 與 duration 在 mvhd / mdhd 的位置相同。
func headerDuration(body []byte) (float64, bool) {
	if len(body) < 20 {
		return 0, false
	}
	var ts, d uint64
	if body[0] == 1 {
		if len(body) < 32 {
			return 0, false
		}
		ts, d = uint64(binary.BigEndian.Uint32(body[20:])), binary.BigEndian.Uint64(body[24:])
	} else {
		ts, d = uint64(binary.BigEndian.Uint32(body[12:])), uint64(binary.BigEndian.Uint32(body[16:]))
	}
	if ts == 0 {
		return 0, false
	}
	return float64(d) / float64(ts), true
}

func moovDuration(moov []byte) (float64, error) {
	var mvhd, video float64
	err := eachBox(moov, func(typ string, body []byte) {
		switch typ {
		case "mvhd":
			mvhd, _ = headerDuration(body)
		case "trak":
			eachBox(body, func(typ string, body []byte) {
				if typ != "mdia" {
					return
				}
				var handler string
				var d float64
				eachBox(body, func(typ string, body []byte) {
					switch typ {
					case "hdlr":
						if len(body) >= 12 {
							handler = string(body[8:12])
						}
					case "mdhd":
						d, _ = headerDuration(body)
					}
				})
				if handler == "vide" && video == 0 {
					video = d
				}
			})
		}
	})
	if err != nil {
		return 0, err
	}
	if video > 0 {
		return video, nil
	}
	if mvhd > 0 {
		return mvhd, nil
	}
	return 0, errors.New("moov 裡沒有長度")
}
