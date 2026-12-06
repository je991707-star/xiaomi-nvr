// 前端時間函式（app/web/common.js）的測試：不管瀏覽器時區是什麼，都要照 NAS 的時區顯示。
// 用不同的系統時區各跑一次：
//   TZ=Asia/Tokyo node --test test/web-time.test.js
//   TZ=America/Los_Angeles node --test test/web-time.test.js
// （Windows 的 Node 不認 IANA 時區名稱，要在 Linux 上跑）
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// common.js 會碰 document / localStorage，給最小的替身
const code = fs.readFileSync(path.join(__dirname, '../app/web/common.js'), 'utf8');
const el = { addEventListener() {}, showModal() {} };
const sandbox = {
  document: { getElementById: () => el, body: { insertAdjacentHTML() {} } },
  localStorage: { getItem: () => null, setItem() {} },
  Intl, Date,
};
const T = vm.runInNewContext(code + '\n;({ setTimeZone, ymd, hms, today, dayStart, appendOnly })', sandbox);

const local = Intl.DateTimeFormat().resolvedOptions().timeZone;

test(`NAS 時區 Asia/Taipei，系統時區 ${local}`, () => {
  T.setTimeZone('Asia/Taipei');
  // 1796520003 = 2026-12-06 09:20:03 +08:00（真實錄影檔名裡的時間）
  assert.strictEqual(T.hms(1796520003), '09:20:03');
  assert.strictEqual(T.ymd(1796520003), '2026-12-06');
  // 台北午夜前後一秒
  assert.strictEqual(T.dayStart('2026-12-06'), 1796486400);
  assert.strictEqual(T.ymd(1796486399) + ' ' + T.hms(1796486399), '2026-12-05 23:59:59');
  assert.strictEqual(T.ymd(1796486400) + ' ' + T.hms(1796486400), '2026-12-06 00:00:00');
});

test('有日光節約的時區：切換當天和隔天的 00:00', () => {
  T.setTimeZone('America/New_York');
  assert.strictEqual(T.dayStart('2026-03-08'), Date.UTC(2026, 2, 8, 5) / 1000); // EST，UTC-5
  assert.strictEqual(T.dayStart('2026-03-09'), Date.UTC(2026, 2, 9, 4) / 1000); // EDT，UTC-4
  assert.strictEqual(T.hms(Date.UTC(2026, 2, 8, 7) / 1000), '03:00:00'); // 02:00 跳到 03:00
});

test('不認得的時區名稱不會壞掉，退回系統時區', () => {
  assert.doesNotThrow(() => T.setTimeZone('Not/AZone'));
  assert.match(T.hms(1796520003), /^\d\d:\d\d:\d\d$/);
});

test('appendOnly：只在尾端新增 vs 中間插入舊檔', () => {
  const a = [{ start: 100, off: 0 }, { start: 200, off: 60 }];
  assert.strictEqual(T.appendOnly(a, [...a, { start: 300, off: 120 }]), true);
  assert.strictEqual(T.appendOnly(a, a), true);
  assert.strictEqual(T.appendOnly(a, [{ start: 100, off: 0 }, { start: 150, off: 60 }, { start: 200, off: 120 }]), false);
  assert.strictEqual(T.appendOnly(a, [a[0]]), false);
});
