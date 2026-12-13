// 自選股第 2 段：即時名額在自選股上看得到的部分（live.ts）。手機與電腦共用這幾個函式；代號是模擬行情的（虛構）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localTextToMicros } from '@istock/sdk';
import type { Quote, WatchlistGroupView } from '@istock/sdk';
import { alwaysOverflow, groupLiveStatus, snapText } from '../src/live.ts';

const quote = (instrument: string, realtime: boolean | undefined, ts?: number): Quote => ({
  instrument, name: '測試', priceDecimals: 2, referencePrice: 100, last: 101, open: 100, high: 101, low: 99, volume: 1000,
  ts, fromSnapshot: true, streamed: false, live: true, trial: false, ...(realtime === undefined ? {} : { realtime }),
});
const group = (id: string, live: WatchlistGroupView['live'], items: string[]): WatchlistGroupView => ({ id, name: id, revision: 0, live, items });

test('WL-2-3 不是即時的列標「快照 10:30」（快照的時間，市場的當地時間）；即時的、還不知道的不標', () => {
  const at = localTextToMicros('2026-12-01T10:30:15', 'SIM');
  assert.equal(snapText(quote('SIM:A001', false, at)), '快照 10:30');
  assert.equal(snapText(quote('SIM:A001', false)), '快照', '沒有時間');
  assert.equal(snapText(quote('SIM:A001', true, at)), '', '改成即時後標示消失');
  assert.equal(snapText(quote('SIM:A001', undefined, at)), '', '還不知道（剛連上、不在盤中）');
  assert.equal(snapText(undefined), '');
});

test('群組的即時狀態：都即時、幾檔不是即時、只要快照不佔名額；空的、還不知道的不寫', () => {
  assert.equal(groupLiveStatus(group('g', 'auto', ['SIM:A001']), 0), '現在都即時');
  assert.equal(groupLiveStatus(group('g', 'always', ['SIM:A001', 'SIM:A002']), 1), '1 檔不是即時');
  assert.equal(groupLiveStatus(group('g', 'snapshot', ['SIM:A001']), undefined), '不佔即時名額');
  assert.equal(groupLiveStatus(group('g', 'auto', ['SIM:A003']), undefined), '');
  assert.equal(groupLiveStatus(group('g', 'auto', []), 0), '');
});

test('一直即時的群組加起來超過名額：同一檔只算一次；自動、只要快照的不算；不知道名額時不寫', () => {
  const groups = [
    group('a', 'always', ['SIM:A001', 'SIM:A002', 'SIM:A003']),
    group('b', 'always', ['SIM:A003', 'SIM:A004']),
    group('c', 'auto', ['SIM:A005']),
    group('d', 'snapshot', ['SIM:A006']),
  ];
  assert.deepEqual(alwaysOverflow(groups, 3), { count: 4, over: 1 });
  assert.deepEqual(alwaysOverflow(groups, 4), { count: 4, over: 0 });
  assert.deepEqual(alwaysOverflow(groups, undefined), { count: 4, over: 0 });
});
