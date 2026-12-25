// 清單留在伺服器的市場（美股第 3 段）：什麼時候問、問什麼、查到的記著。
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import '../../server/src/markets.ts';
import { ServerListed } from '../src/data/server-list.ts';

function open(t: TestContext, known: string[] = []) {
  const asked: string[] = [];
  let down = false;
  t.mock.method(globalThis, 'fetch', async (path: string, init?: RequestInit) => {
    assert.ok(init?.signal, '有時限：伺服器一直不回，Enter 不會一直等');
    const params = new URL(path, 'http://test').searchParams;
    asked.push(params.has('q') ? `q=${params.get('q')}` : `codes=${params.get('codes')}`);
    if (down) throw new TypeError('test');
    const symbols = params.has('q') ? [params.get('q')!, `${params.get('q')}X`] : params.get('codes')!.split(',').filter((c) => !c.startsWith('NO'));
    return new Response(JSON.stringify({ instruments: symbols.map((symbol) => ({ instrument: `US:${symbol}`, symbol, name: symbol, kind: 'stock', priceDecimals: 4, tickRule: 'us-stock' })) }));
  });
  const list = new ServerListed((code) => known.includes(code) || list.found(code) !== undefined);
  return { list, asked, down: (on: boolean) => { down = on; } };
}

test('伺服器沒有跑這種市場：完全不問', async (t) => {
  const h = open(t);
  assert.deepEqual(h.list.markets(), []);
  h.list.running(['taifex']);
  assert.deepEqual([h.list.markets(), await h.list.search('SPY')], [[], []]);
  await h.list.lookup(['SPY']);
  assert.deepEqual(h.asked, []);
});

test('打字找：大小寫、全形照轉；空白、太長的不問；查到的記著', async (t) => {
  const h = open(t);
  h.list.running(['taifex', 'us']);
  assert.deepEqual(h.list.markets(), ['美股']);
  assert.deepEqual((await h.list.search(' ｓpy ')).map((i) => i.instrument), ['US:SPY', 'US:SPYX']);
  assert.deepEqual([h.list.found('spy'), h.list.found('us:SPYX'), h.list.found('QQQ')], ['US:SPY', 'US:SPYX', undefined]);
  await h.list.search('  ');
  await h.list.search('A'.repeat(41));
  assert.deepEqual(h.asked, ['q=SPY']);
  await h.list.search('A'.repeat(40));
  assert.equal(h.asked.length, 2);
});

test('一串代號：手上認得的、別的市場的、太長的不問，重複的問一次，一次最多 100 個；問不到丟錯', async (t) => {
  const h = open(t, ['2330']);
  h.list.running(['us']);
  await h.list.lookup(['2330', 'spy', 'SPY', 'US:QQQ', 'SIM:9999', 'NOPE', 'B'.repeat(41)]);
  assert.deepEqual(h.asked, ['codes=SPY,QQQ,NOPE']);
  assert.deepEqual([h.list.found('spy'), h.list.found('US:QQQ'), h.list.found('NOPE')], ['US:SPY', 'US:QQQ', undefined]);
  await h.list.lookup(['SPY', 'US:QQQ']);
  assert.equal(h.asked.length, 1, '查到過的不再問');
  await h.list.lookup(Array.from({ length: 201 }, (_, i) => `C${i}`));
  assert.deepEqual(h.asked.slice(1).map((a) => a.split(',').length), [100, 100, 1]);
  h.down(true);
  await assert.rejects(h.list.lookup(['ZZ']));
  await assert.rejects(h.list.search('ZZ'));
});
