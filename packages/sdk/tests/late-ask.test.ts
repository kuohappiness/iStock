// 打字時問伺服器的那一段（late-ask.ts）：停一下才問、舊的不算、Enter 可以不等那一下。
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import '../../../apps/server/src/markets.ts';
import { appendFound, createLateAsk, exactMayCome, LATE_ASK_MS, marketTag, parseCodes, pasteSummary, provisionalInfo, shownName } from '../src/index.ts';

function late(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ask = createLateAsk();
  const asked: string[] = [];
  const got: unknown[] = [];
  const answers = new Map<string, { resolve(v: string): void; reject(e: Error): void }>();
  return {
    ask, asked, got, answers, pass: (ms: number) => t.mock.timers.tick(ms),
    type: (text: string) => ask.ask(() => { asked.push(text); return new Promise<string>((resolve, reject) => answers.set(text, { resolve, reject })); }, (a) => got.push([text, a])),
    settled: () => new Promise((r) => setImmediate(r)),
  };
}

test('停一下才問；一直打只問最後一次', async (t) => {
  const h = late(t);
  h.type('S'); h.pass(LATE_ASK_MS - 1); h.type('SP'); h.pass(LATE_ASK_MS - 1);
  assert.deepEqual([h.asked, h.ask.pending], [[], true]);
  h.pass(1);
  assert.deepEqual(h.asked, ['SP']);
  h.answers.get('SP')!.resolve('好');
  await h.settled();
  assert.deepEqual([h.got, h.ask.pending], [[['SP', '好']], false]);
});

test('問的途中又打了字、取消了：晚到的不算；問不到是 undefined', async (t) => {
  const h = late(t);
  h.type('S'); h.pass(LATE_ASK_MS);
  h.type('SP');
  h.answers.get('S')!.resolve('舊的');
  await h.settled();
  assert.deepEqual(h.got, []);
  h.pass(LATE_ASK_MS);
  h.answers.get('SP')!.reject(new Error('連不上'));
  await h.settled();
  assert.deepEqual(h.got, [['SP', undefined]]);
  h.type('SPY'); h.pass(LATE_ASK_MS); h.ask.cancel();
  h.answers.get('SPY')!.resolve('晚到');
  await h.settled();
  assert.deepEqual([h.got.length, h.ask.pending], [1, false]);
  h.type('X'); h.ask.cancel(); h.pass(LATE_ASK_MS * 2);
  assert.ok(!h.asked.includes('X'), '取消了就不問');
});

test('settle：馬上問、只問一次，done 叫過之後才好；沒有在等的、被換掉的也會好', async (t) => {
  const h = late(t);
  await h.ask.settle();
  h.type('SPY');
  let done = false;
  const wait = h.ask.settle().then(() => { done = true; assert.equal(h.got.length, 1); });
  void h.ask.settle();
  assert.deepEqual(h.asked, ['SPY'], '不等那一下');
  h.pass(LATE_ASK_MS * 2);
  assert.deepEqual(h.asked, ['SPY']);
  await h.settled();
  assert.equal(done, false);
  h.answers.get('SPY')!.resolve('好');
  await wait;
  h.type('A');
  const replaced = h.ask.settle();
  h.type('B');
  await replaced;
  const cancelled = h.ask.settle();
  h.ask.cancel();
  await cancelled;
});

test('接在後面：已經列出來的不動、不重複', () => {
  const list = (...ids: string[]) => ids.map((instrument) => ({ instrument }));
  assert.deepEqual(appendFound(list('T:1', 'US:F'), list('US:F', 'US:FA')).map((i) => i.instrument), ['T:1', 'US:F', 'US:FA']);
});

test('美股還沒查過名稱的：先給一份暫時的（4 位小數、名稱是代號），畫面上不重複寫代號、標出市場；別的市場沒有', () => {
  const info = provisionalInfo('US:BRK.B')!;
  assert.deepEqual(info, { instrument: 'US:BRK.B', symbol: 'BRK.B', name: 'BRK.B', kind: 'stock', priceDecimals: 4, tickRule: 'us-stock' });
  assert.deepEqual([shownName(info), shownName({ ...info, name: 'Sample' }), shownName({ instrument: 'SIM:A001', symbol: 'A001', name: 'A001' }), shownName(undefined)], ['', 'Sample', 'A001', ''], '別的市場照原樣寫');
  assert.deepEqual([marketTag('US:SPY'), marketTag('SIM:A001'), marketTag('TAIFEX:TXFR1'), marketTag('看不懂')], ['美股', '', '', '']);
  for (const id of ['SIM:A001', 'TAIFEX:TXFR1', 'XX:1', '看不懂']) assert.equal(provisionalInfo(id), undefined, id);
});

test('一串代號：還在問伺服器時寫「正在找」，不寫「不認得」', () => {
  const r = parseCodes('1 SPY', (c) => (c === '1' ? 'T:1' : undefined), new Set());
  assert.equal(pasteSummary(r, true), '認得 1 檔・正在找 SPY');
  assert.equal(pasteSummary(r), '認得 1 檔・不認得 SPY');
});

test('Enter 要不要等：英文字母開頭、列出來的又沒有代號一樣的才等', () => {
  const shown = [{ instrument: 'SIM:A001' }];
  assert.deepEqual([exactMayCome('f', undefined, shown), exactMayCome(' Ｆ', undefined, shown), exactMayCome('A001', 'SIM:A001', shown), exactMayCome('F', 'US:F', shown)], [true, true, false, true]);
  assert.deepEqual([exactMayCome('台', undefined, shown), exactMayCome('00', undefined, shown), exactMayCome('', undefined, [])], [false, false, false]);
});
