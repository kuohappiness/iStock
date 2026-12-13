// 自選股第 4 段：備註的字數與原因（note.ts）、群組摘要（summary.ts）、備註的整理與檢查（@istock/model 的 watchlist.ts）。
// 手機與電腦共用這幾個函式；代號是模擬行情的（虛構），備註的字是自編的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkNote, NOTE_LIMITS, normalizeNote, noteLength } from '@istock/sdk';
import type { Quote } from '@istock/sdk';
import { noteCount, noteReason, overText } from '../src/note.ts';
import { groupSummary, summaryDirection, summaryText } from '../src/summary.ts';

const quote = (instrument: string, reference: number | undefined, last: number | undefined): Quote => ({
  instrument, name: '測試', priceDecimals: 2, referencePrice: reference, last, open: undefined, high: undefined, low: undefined, volume: undefined,
  ts: undefined, fromSnapshot: false, streamed: true, live: true, trial: false,
});

test('WL-4-4 摘要：3 漲 2 跌 1 平，數字一樣；平均幅度是六檔幅度的平均', () => {
  // 參考價都是 100.00（整數價 10000）：+1%、+2%、+3%、-1%、-5%、0%（加起來是 0）
  const lasts = [10100, 10200, 10300, 9900, 9500, 10000];
  const quotes = new Map(lasts.map((last, i) => [`SIM:A00${i + 1}`, quote(`SIM:A00${i + 1}`, 10000, last)]));
  const s = groupSummary([...quotes.keys()], (id) => quotes.get(id));
  assert.deepEqual({ up: s.up, down: s.down, flat: s.flat, none: s.none, snapshot: s.snapshot }, { up: 3, down: 2, flat: 1, none: 0, snapshot: 0 });
  assert.ok(Math.abs(s.avgPct! - 0) < 1e-9, String(s.avgPct));
  assert.equal(summaryText(s), '漲 3・跌 2・平 1・平均 0.00%');
  assert.equal(summaryDirection(s), 'flat');
  // 跟著成交更新：A006 從平盤漲到 +6%
  quotes.set('SIM:A006', quote('SIM:A006', 10000, 10600));
  const after = groupSummary([...quotes.keys()], (id) => quotes.get(id));
  assert.equal(summaryText(after), '漲 4・跌 2・平 0・平均 +1.00%');
  assert.equal(summaryDirection(after), 'up');
});

test('摘要：還沒成交、沒有參考價的不算進漲跌與平均，另外寫幾檔；空的群組沒有字', () => {
  const quotes = new Map<string, Quote>([
    ['SIM:A001', quote('SIM:A001', 10000, 9800)],
    ['SIM:A002', quote('SIM:A002', 10000, undefined)],
    ['SIM:A003', quote('SIM:A003', undefined, 10000)],
  ]);
  const s = groupSummary(['SIM:A001', 'SIM:A002', 'SIM:A003', 'SIM:A004'], (id) => quotes.get(id));
  assert.deepEqual(s, { up: 0, down: 1, flat: 0, none: 3, snapshot: 0, avgPct: -2 });
  assert.equal(summaryText(s), '漲 0・跌 1・平 0・平均 -2.00%・3 檔沒有成交');
  assert.equal(summaryDirection(s), 'down');
  const nothing = groupSummary(['SIM:A002'], (id) => quotes.get(id));
  assert.equal(nothing.avgPct, undefined);
  assert.equal(summaryText(nothing), '漲 0・跌 0・平 0・1 檔沒有成交');
  assert.equal(summaryText(groupSummary([], () => undefined)), '');
});

test('摘要：這台沒收即時成交的（別組、只有快照）照樣算，另外寫幾檔是快照；還不知道的不算快照', () => {
  const q = (id: string, last: number, realtime: boolean | undefined): Quote => ({ ...quote(id, 10000, last), ...(realtime === undefined ? {} : { realtime }) });
  const quotes = new Map<string, Quote>([
    ['SIM:A001', q('SIM:A001', 10100, false)],
    ['SIM:A002', q('SIM:A002', 9900, true)],
    ['SIM:A003', q('SIM:A003', 10000, undefined)],
  ]);
  const s = groupSummary([...quotes.keys()], (id) => quotes.get(id));
  assert.equal(s.snapshot, 1);
  assert.equal(summaryText(s), '漲 1・跌 1・平 1・平均 0.00%・1 檔是快照');
});

test('WL-4-2 字數：100 個字可以、101 個字擋下並寫出原因；換行與頭尾空白整理掉再數', () => {
  assert.equal(NOTE_LIMITS.length, 100);
  assert.deepEqual(noteCount('回到 600 再看'), { count: 9, over: 0, text: '9 / 100' });
  assert.deepEqual(noteCount('備'.repeat(100)), { count: 100, over: 0, text: '100 / 100' });
  assert.deepEqual(noteCount('備'.repeat(101)), { count: 101, over: 1, text: '101 / 100' });
  assert.equal(overText(1), '最多 100 個字，多了 1 個字');
  assert.deepEqual(noteCount(`  ${'🚀'.repeat(100)}\n`), { count: 100, over: 0, text: '100 / 100' }, '表情符號一個算一個字');
  assert.equal(noteReason('noteTooLong'), '備註最多 100 個字');
  assert.equal(noteReason('tooManyNotes'), '有備註的股票最多 2,000 檔，先刪掉幾則');
  assert.equal(noteReason('badNote'), '備註裡有不能用的字');
  assert.equal(noteReason('沒有連上伺服器'), '沒有連上伺服器', '主程式給的字照寫');
  assert.equal(noteReason(undefined), '沒有存成');
});

test('備註的整理與檢查：裝置整理過的一定通過伺服器的檢查（101 個字以外）', () => {
  assert.equal(normalizeNote('  第一行\n第二行\r\n\t第三行  '), '第一行 第二行 第三行');
  assert.equal(normalizeNote('段落 分隔'), '段落 分隔');
  assert.equal(noteLength('a🚀中'), 3);
  for (const raw of ['', '   ', '好', '一\n二', ` ${'備'.repeat(100)} `, '🚀'.repeat(100), 'tab\there']) {
    assert.equal(checkNote(normalizeNote(raw)), undefined, JSON.stringify(raw));
  }
  assert.equal(checkNote(normalizeNote('備'.repeat(101))), 'noteTooLong');
  assert.equal(checkNote('換\n行'), 'badNote');
  assert.equal(checkNote(' 頭'), 'badNote');
  assert.equal(checkNote('\ud83d'), 'badNote');
  assert.equal(checkNote(7), 'badNote');
});
