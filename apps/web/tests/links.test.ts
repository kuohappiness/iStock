// 連動群組裡有一個面板換股票時丟錯（第一批第 2 段第二輪審查）：其他面板照樣換，丟錯的那個不留在群組裡。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { InstrumentId, Panel } from '@istock/sdk';
import { Links } from '../src/links.ts';

const links = () => new Links({ onViewing: () => {}, onBegin: () => {} });
const panel = (seen: InstrumentId[], broken = false): Panel => ({
  setInstrument: (id) => { if (broken) throw new Error('壞掉的面板'); seen.push(id); },
  dispose: () => {},
});

test('同一群組裡一個面板丟錯：排在後面的面板照樣換', () => {
  const group = links();
  const before: InstrumentId[] = [];
  const after: InstrumentId[] = [];
  group.attach('A', panel(before));
  group.attach('A', panel([], true));
  group.attach('A', panel(after));
  group.select('A', 'SIM:0002', null);
  assert.deepEqual(before, ['SIM:0002']);
  assert.deepEqual(after, ['SIM:0002']);
});

test('掛上群組時就換不了那一檔：丟出錯誤，而且不留在群組裡', () => {
  const group = links();
  group.select('A', 'SIM:0001', null);
  let calls = 0;
  const broken: Panel = { setInstrument: () => { calls++; throw new Error('壞掉的面板'); }, dispose: () => {} };
  assert.throws(() => group.attach('A', broken), /壞掉的面板/);
  group.select('A', 'SIM:0002', null);
  assert.equal(calls, 1, '之後換股票不再叫到它');
});

test('固定看一檔的面板（hold）：那一檔也算正在看的；拿掉後不算', () => {
  const seen: InstrumentId[][] = [];
  const group = new Links({ onViewing: (ids) => seen.push(ids), onBegin: () => {} });
  group.select('A', 'SIM:0001', null);
  group.attach('A', panel([]));
  group.hold('kline-2', 'SIM:0009');
  assert.deepEqual(seen.at(-1), ['SIM:0001', 'SIM:0009']);
  const n = seen.length;
  group.hold('kline-2', 'SIM:0009');
  assert.equal(seen.length, n, '一樣的不重送');
  group.hold('kline-2', undefined);
  assert.deepEqual(seen.at(-1), ['SIM:0001']);
});
