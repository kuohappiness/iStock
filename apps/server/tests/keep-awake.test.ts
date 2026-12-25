// 6b 保持清醒：交易日的 08:30～13:45（行情時鐘）要求不睡眠，時間到就放掉；休市日不要；要求的程序自己結束了，下一分鐘再要一次。
// Windows 的那一條在執行機上真的要一次，看 `powercfg /requests` 有沒有出現、放掉之後有沒有消失。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localTextToMicros } from '@istock/sdk';
import type { Micros } from '@istock/sdk';
import { createCalendar } from '../src/core/calendar.ts';
import { createKeepAwake } from '../src/core/keep-awake.ts';
import type { KeepAwakeHold } from '../src/core/keep-awake.ts';
import type { Logger } from '../src/core/log.ts';
import { currentPlatform } from '../src/platform/index.ts';

const quiet: Logger = { info() {}, warn() {}, error() {}, flush: async () => {}, close: async () => {} };
const at = (text: string): Micros => localTextToMicros(text, 'TWSE');

function setup(start: string) {
  let now = at(start);
  const holds: { released: boolean; exit(): void }[] = [];
  const due: (() => void)[] = [];
  const calendar = createCalendar({ TWSE: { years: [2026], days: ['2026-12-25'] } });
  const keep = createKeepAwake({
    venues: ['TWSE'], calendar, now: () => now,
    hold(): KeepAwakeHold {
      const listeners: (() => void)[] = [];
      const h = { released: false, exit: () => { for (const fn of listeners) fn(); } };
      holds.push(h);
      return { release() { h.released = true; }, onExit(fn) { listeners.push(fn); } };
    },
    timers: { setTimeout: (fn) => { due.push(fn); return due.length; }, clearTimeout() { due.length = 0; } },
    log: quiet,
  });
  return { keep, holds, calendar, set(text: string) { now = at(text); keep.check(); } };
}

test('6-6 保持清醒：交易日 08:30 起要、13:45 放掉；08:29 與 13:45 之後不要', () => {
  const s = setup('2026-12-01 08:29:59');
  assert.equal(s.keep.held, false);
  s.set('2026-12-01 08:30:00');
  assert.equal(s.keep.held, true);
  s.set('2026-12-01 13:44:59');
  assert.equal(s.holds.length, 1, '時間內不重要');
  s.set('2026-12-01 13:45:00');
  assert.equal(s.keep.held, false);
  assert.equal(s.holds[0]!.released, true);
  s.keep.stop();
});

test('6-6 保持清醒：週末、休市日、使用者標記休市的那天不要；表上沒有那一年的照交易日算', () => {
  const s = setup('2026-12-05 09:00:00');
  assert.equal(s.keep.held, false, '週六');
  s.set('2026-12-25 09:00:00');
  assert.equal(s.keep.held, false, '表上的休市日');
  s.calendar.markClosed('TWSE', '2026-12-28');
  s.set('2026-12-28 09:00:00');
  assert.equal(s.keep.held, false, '使用者標記的');
  s.set('2027-01-04 09:00:00');
  assert.equal(s.keep.held, true, '不知道是不是交易日：照交易日算');
  s.keep.stop();
});

test('保持清醒：美股只看正規盤（09:00～16:15），夜盤、盤前、盤後不要', () => {
  let now = 0;
  const calendar = createCalendar({});
  const keep = createKeepAwake({ venues: ['US'], calendar, now: () => now, hold: () => ({ release() {}, onExit() {} }), timers: { setTimeout: () => 0, clearTimeout() {} }, log: quiet });
  for (const [text, held] of [['2026-12-01 21:30:00', false], ['2026-12-02 05:00:00', false], ['2026-12-02 08:59:59', false], ['2026-12-02 09:00:00', true], ['2026-12-02 16:14:59', true], ['2026-12-02 16:15:00', false], ['2026-12-02 19:00:00', false]] as const) {
    now = localTextToMicros(text, 'US');
    keep.check();
    assert.equal(keep.held, held, text);
  }
  keep.stop();
});

test('6-6 保持清醒：要求的程序自己結束了，下一次檢查再要一次；停下時放掉', () => {
  const s = setup('2026-12-01 09:00:00');
  assert.equal(s.holds.length, 1);
  s.holds[0]!.exit();
  assert.equal(s.keep.held, false);
  s.set('2026-12-01 09:01:00');
  assert.equal(s.holds.length, 2);
  s.keep.stop();
  assert.equal(s.holds[1]!.released, true);
  s.set('2026-12-01 09:02:00');
  assert.equal(s.holds.length, 2, '停下之後不再要');
});

const requests = () => execFileSync(join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'powercfg.exe'), ['/requests'], { encoding: 'utf8', windowsHide: true });
const held = () => /powershell\.exe/i.test(requests());
async function until(check: () => boolean, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 250))) if (check()) return true;
  return check();
}

test('6-6 Windows：要求出現在 powercfg /requests，放掉之後消失', { skip: process.platform !== 'win32' }, async () => {
  assert.equal(held(), false, '開始前沒有');
  const hold = currentPlatform().keepAwake();
  try {
    assert.equal(await until(held, 30_000), true, '30 秒內出現');
  } finally {
    hold.release();
  }
  assert.equal(await until(() => !held(), 15_000), true, '放掉之後 15 秒內消失');
});

test('6-6 Windows：通行碼這類的檔可以另外給一個帳號讀；doctor 照給的帳號判斷', { skip: process.platform !== 'win32' }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'istock-acl-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'admin.key');
  writeFileSync(file, 'x');
  const platform = currentPlatform();
  const USERS = 'S-1-5-32-545';
  platform.restrictFile(file, [USERS]);
  assert.equal(platform.checkPrivate(file, 'file', [USERS]).ok, true);
  assert.equal(platform.checkPrivate(file, 'file').ok, false, '沒說要給的帳號讀得到：算沒通過');
  assert.throws(() => platform.restrictFile(file, ['Users']), /SID/);
});

test('補審 126①：Windows 的保持清醒起不來（找不到 PowerShell：只有 error、沒有 exit）也通知「結束了」，只通知一次', { skip: process.platform === 'win32' ? '這台有 PowerShell' : false }, async () => {
  const { keepAwake } = await import('../src/platform/windows/keep-awake.ts');
  const hold = keepAwake();
  let ended = 0;
  hold.onExit(() => { ended++; });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(ended, 1);
  hold.release();
});
