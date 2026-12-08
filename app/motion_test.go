package main

import (
	"context"
	"strings"
	"sync/atomic"
	"testing"
)

// 兩張 160x90 灰階畫面：第二張在第 (row, col) 格塗一塊 w x h 的亮點
func frames(row, col, w, h int, noise byte) []byte {
	const size = frameW * frameH
	raw := make([]byte, 2*size)
	for i := range raw {
		raw[i] = 100
	}
	for i := size; i < 2*size; i++ {
		raw[i] += noise // 雜訊：小於 pixDiff 不算
	}
	for y := row * 10; y < row*10+h; y++ {
		for x := col * 10; x < col*10+w; x++ {
			raw[size+y*frameW+x] = 200
		}
	}
	return raw
}

func TestDiffFrames(t *testing.T) {
	kf := diffFrames(frames(2, 5, 10, 10, 10), []float32{0, 3.2})
	if len(kf) != 1 || kf[0].T != 3.2 || string(kf[0].C) != string([]byte{2*16 + 5, 100}) {
		t.Fatalf("整格變動：%+v", kf)
	}
	if kf := diffFrames(frames(0, 0, 0, 0, 15), nil); len(kf) != 0 {
		t.Fatalf("只有雜訊不該有資料：%+v", kf)
	}
	if kf := diffFrames(frames(1, 1, 1, 2, 0), nil); len(kf) != 0 {
		t.Fatalf("少於 cellFloor 的格子不存：%+v", kf)
	}
}

func testMotion(t *testing.T, segs ...Seg) *Motion {
	ix := &Index{cams: map[string]*camData{"cam": {segs: segs}}}
	return NewMotion(t.TempDir(), ix, 2)
}

func kfAt(t float32, cellVals ...byte) motionKF { return motionKF{T: t, C: cellVals} }

func TestEvents(t *testing.T) {
	m := testMotion(t)
	lights := []byte{}
	for i := 0; i < cells; i++ {
		lights = append(lights, byte(i), 80)
	}
	m.put("cam", &motionSeg{Start: 1000, K: []motionKF{
		kfAt(3, 40, 50),         // 事件 1 開始
		kfAt(9, 40, 50, 41, 60), // 6 秒後：併進事件 1，峰值 2 格
		kfAt(15, 0, 90),         // 第 0 格是時間戳（預設忽略）→ 不算
		kfAt(30, 40, 5),         // 5% 低於靈敏度 5 的門檻 12% → 不算
		kfAt(40, lights...),     // 整個畫面一起變（開燈）→ 不算
		kfAt(50, 70, 20),        // 事件 2
	}})
	segs := []DaySeg{{Seg: Seg{Start: 1000, Dur: 60}}, {Seg: Seg{Start: 1060, Dur: 60}}}
	ev, n := m.Events("cam", segs)
	if n != 1 {
		t.Fatalf("已分析段數 %d，預期 1", n)
	}
	want := []MotionEvent{{Start: 1000, End: 1012, Peak: 1009, Cells: 2}, {Start: 1047, End: 1053, Peak: 1050, Cells: 1}}
	if len(ev) != len(want) || ev[0] != want[0] || ev[1] != want[1] {
		t.Fatalf("事件 %+v，預期 %+v", ev, want)
	}

	// 調高靈敏度：5% 也算 → 第 30 秒變成事件；忽略格改掉 → 第 15 秒的時間戳格也算
	if err := m.SetSettings("cam", MotionSettings{Sensitivity: 10, Mask: strings.Repeat("0", cells)}); err != nil {
		t.Fatal(err)
	}
	if ev, _ := m.Events("cam", segs); len(ev) != 3 || ev[0].End != 1018 || ev[1].Start != 1027 {
		t.Fatalf("靈敏度 10、不忽略：%+v", ev)
	}
}

func TestSettingsValidate(t *testing.T) {
	m := testMotion(t)
	for _, bad := range []MotionSettings{{Sensitivity: 0, Mask: defaultMask}, {Sensitivity: 11, Mask: defaultMask}, {Sensitivity: 5, Mask: "01"}, {Sensitivity: 5, Mask: strings.Repeat("2", cells)}} {
		if m.SetSettings("cam", bad) == nil {
			t.Errorf("應該拒絕 %+v", bad)
		}
	}
	if s := m.Settings("cam"); s.Sensitivity != 5 || s.Mask != defaultMask {
		t.Fatalf("預設值 %+v", s)
	}
}

// 分析一輪 → 寫檔 → 重開（NewMotion 讀回）結果與設定都還在，而且不會重新分析
func TestRunPersist(t *testing.T) {
	dir := t.TempDir()
	ix := &Index{cams: map[string]*camData{"cam": {segs: []Seg{{Start: 1796486400, Dur: 60, Path: "a"}, {Start: 1796486460, Dur: 60, Path: "b"}}}}}
	var calls atomic.Int32
	m := NewMotion(dir, ix, 2)
	m.analyze = func(ctx context.Context, path string) ([]motionKF, error) {
		calls.Add(1)
		return []motionKF{kfAt(3, 40, 50)}, nil
	}
	m.round(context.Background())
	m.flush()
	if calls.Load() != 2 {
		t.Fatalf("分析 %d 段，預期 2", calls.Load())
	}
	if err := m.SetSettings("cam", MotionSettings{Sensitivity: 8, Mask: defaultMask}); err != nil {
		t.Fatal(err)
	}

	m2 := NewMotion(dir, ix, 1)
	m2.analyze = func(ctx context.Context, path string) ([]motionKF, error) {
		t.Fatal("已分析過的不該重做")
		return nil, nil
	}
	m2.round(context.Background())
	if a, q := m2.Status(); a != 2 || q != 0 {
		t.Fatalf("讀回 %d 段、待分析 %d", a, q)
	}
	if s := m2.Settings("cam"); s.Sensitivity != 8 {
		t.Fatalf("設定沒讀回：%+v", s)
	}
	ev, _ := m2.Events("cam", []DaySeg{{Seg: ix.cams["cam"].segs[0]}, {Seg: ix.cams["cam"].segs[1]}})
	if len(ev) != 2 {
		t.Fatalf("讀回後的事件：%+v", ev)
	}
}
