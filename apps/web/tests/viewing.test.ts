// 正在看的那幾檔要怎麼訂（src/data/viewing.ts；大盤指數第 2 段的釘住）。預期值是手寫的字面值。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { InstrumentId } from '@istock/sdk';
import { Pins, planViewing } from '../src/data/viewing.ts';

const A = 'SIM:A001' as InstrumentId, B = 'SIM:A002' as InstrumentId, X = 'SIM:IX0001' as InstrumentId;

test('換股：新的訂 viewing、舊的移到 recent', () => {
  assert.deepEqual(planViewing({ viewing: [A], recent: [] }, [B], [A], [], 5), {
    viewing: [B], recent: [A], subscribeViewing: [B], unsubscribeViewing: [A], subscribeRecent: [A], unsubscribeRecent: [],
  });
});

test('釘住的一直在 viewing：換股不退它、不進 recent；選著它再換走也不退', () => {
  const pinned = planViewing({ viewing: [A], recent: [] }, [A], [A], [X], 5);
  assert.deepEqual(pinned, { viewing: [A, X], recent: [], subscribeViewing: [X], unsubscribeViewing: [], subscribeRecent: [], unsubscribeRecent: [] });
  assert.equal(planViewing({ viewing: [X], recent: [] }, [X], [A], [X], 5), undefined, '選了釘住的那一檔：viewing 一樣、什麼都不送');
  const away = planViewing({ viewing: [X], recent: [] }, [B], [X], [X], 5)!;
  assert.deepEqual(away.unsubscribeViewing, [], '換走了照樣釘著');
  assert.deepEqual(away.recent, []);
});

test('放掉釘住的：直接退，不進 recent；連動群組還選著它就不退', () => {
  assert.deepEqual(planViewing({ viewing: [A, X], recent: [] }, [A], [A], [], 5), {
    viewing: [A], recent: [], subscribeViewing: [], unsubscribeViewing: [X], subscribeRecent: [], unsubscribeRecent: [],
  });
  assert.equal(planViewing({ viewing: [X], recent: [] }, [X], [X], [], 5), undefined);
});

test('recent 最多 limit 檔，擠出去的退訂；回到 viewing 的從 recent 拿掉', () => {
  const p = planViewing({ viewing: [A], recent: [B] }, [B], [A], [], 1)!;
  assert.deepEqual([p.recent, p.subscribeRecent, p.unsubscribeRecent], [[A], [A], [B]]);
});

test('Pins：同一檔釘兩次要放兩次；放的函式叫兩次只算一次；只在第一次釘上、最後一次放掉時叫 changed', () => {
  let changed = 0;
  const pins = new Pins(() => { changed++; });
  const first = pins.pin(X);
  const second = pins.pin(X);
  assert.equal(changed, 1);
  first();
  first();
  assert.deepEqual([...pins.keys()], [X], '放兩次同一個只算一次');
  assert.equal(changed, 1);
  second();
  assert.deepEqual([...pins.keys()], []);
  assert.equal(changed, 2);
});
