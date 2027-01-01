// 給交易分析的帳務（src/analysis.ts）：和虛構券商自己記的帳一筆一筆比；沒配齊的、不知道的是 null；別的帳戶不給。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readTradingFacts, rebuild, writeFeePlans, writeMark, writeReceived } from '../src/index.ts';
import { loadSample, makeSample, SAMPLE_ACCOUNT } from '../src/sample.ts';
import { at, closedLot, dumpDerived, dumpRaw, open, openLot, position, positionsRound, realizedRound, sale } from './support/kit.ts';

const COND = { Cash: 'cash', MarginTrading: 'margin', ShortSelling: 'short' } as const;

test('兩年的虛構帳務：每一筆平倉、每一批、還沒賣的、每天的庫存，都和券商記的一樣；只讀，一列都不改', async () => {
  const sample = makeSample(1);
  const db = await open();
  loadSample(db, sample);
  rebuild(db);
  const before = [dumpRaw(db), dumpDerived(db)];
  const facts = readTradingFacts(db, [SAMPLE_ACCOUNT, 'other']);
  assert.deepEqual([dumpRaw(db), dumpDerived(db)], before);
  assert.deepEqual(facts.accounts, [{ account: SAMPLE_ACCOUNT, source: 'sinopac', at: Date.parse('2025-12-31T20:30:00+08:00') * 1000 }]);
  assert.deepEqual(facts.names.map((n) => n.instrument), [...new Set([...facts.realized, ...facts.openLots].map((r) => r.instrument))].sort());
  assert.ok(facts.names.every((n) => n.name.length > 0));
  const symbol = (id: string) => id.slice(id.indexOf(':') + 1);
  const { answers } = sample;
  assert.ok(answers.sales.length > 100);
  assert.deepEqual(
    facts.realized.map((r) => [r.closeDay, symbol(r.instrument), r.kind, r.direction, r.quantity, r.price, r.pnl, r.closeCost, ...(r.lots ?? []).map((l) => [l.openDay, l.quantity, l.openPrice, l.fee].join())].join('|')).sort(),
    answers.sales.map((s) => [s.closeDay, s.symbol, COND[s.cond], s.cond === 'ShortSelling' ? 'short' : 'long', s.quantity, s.price, s.pnl, s.closeCost, ...s.lots.map((l) => [l.openDay, l.quantity, l.price, l.fee].join())].join('|')).sort());
  assert.deepEqual(
    facts.openLots.map((o) => [symbol(o.instrument), o.kind, o.openDay, o.quantity, o.openPrice, o.fee, o.asOf].join('|')).sort(),
    answers.openLots.map((o) => [o.symbol, COND[o.cond], o.openDay, o.quantity, o.price, o.fee, sample.days.at(-1)].join('|')).sort());
  const last = [...answers.positions].at(-1)!;
  assert.deepEqual(new Map(facts.positionDays.filter((p) => p.day === last[0]).map((p) => [`${symbol(p.instrument)}|${p.kind}`, p.quantity])), new Map([...last[1]].map(([key, n]) => { const [code, cond] = key.split('|'); return [`${code}|${COND[cond as keyof typeof COND]}`, n]; })));
  assert.ok(facts.covered.some((c) => c.what === 'realized' && c.day === sample.days.at(-1) && c.state === 'ok'));
  assert.deepEqual(readTradingFacts(db, ['other']), { accounts: [], names: [], realized: [], openLots: [], positionDays: [], covered: [], marks: [], received: [], feePlans: [] });
});

test('不知道的是 null，不是 0：沒配到明細的、融資的除權息、明細沒寫的手續費；使用者寫的照現在算數的那一次', async () => {
  const db = await open();
  positionsRound(db, '2026-03-04', [position({ cond: 'MarginTrading' })], [[openLot({ cond: 'MarginTrading', fee: null })]]);
  realizedRound(db, ['2026-03-04', '2026-03-04'], [sale(), sale({ id: 1, code: '9102', cond: 'MarginTrading', dseq: 'D3', seqno: '3' }), sale({ id: 2, code: '9103', dseq: 'D4', seqno: '4' }), sale({ id: 3, code: '9104', dseq: 'D5', seqno: '5' })], [
    [closedLot({ ex_dividend_amt: 300 })], [closedLot({ code: '9102', cond: 'MarginTrading', ex_dividend_amt: 300 })], undefined, [closedLot({ code: '9104', quantity: 400 })],
  ]);
  rebuild(db);
  const T = at('2026-03-04');
  writeMark(db, 'TWSE:000011', 'long', { at: T });
  writeMark(db, 'TWSE:000012', 'long', { at: T });
  writeMark(db, 'TWSE:000012', null, { at: T });
  writeReceived(db, { account: 'acct-1', instrument: 'TWSE:000011', exDay: '2026-01-15' }, 1234.5, { at: T });
  writeReceived(db, { account: 'acct-2', instrument: 'TWSE:000011', exDay: '2026-01-15' }, 9, { at: T });
  writeFeePlans(db, 'acct-1', [{ from: '2026-01-01', discount: 0.6, minFee: 1, basis: 'auto' }], { at: T });
  writeFeePlans(db, 'acct-2', [{ from: '2026-01-01', discount: 0.5, minFee: 1, basis: 'auto' }], { at: T });
  const facts = readTradingFacts(db, ['acct-1']);
  const of = (code: string) => facts.realized.find((r) => r.instrument.endsWith(`:${code}`))!;
  assert.deepEqual([of('9101').lots!.map((l) => l.dividendInPnl), of('9102').lots!.map((l) => l.dividendInPnl), of('9103').lots, of('9104').lots], [[300], [null], null, null]);
  assert.deepEqual(facts.openLots.map((o) => [o.kind, o.fee]), [['margin', null]]);
  assert.deepEqual(facts.accounts, [{ account: 'acct-1', source: 'sinopac', at: at('2026-03-04') }], '庫存 20:30、已實現 20:31：取比較早的');
  const half = await open();
  positionsRound(half, '2026-03-04', [position()], [[openLot()]]);
  rebuild(half);
  assert.deepEqual(readTradingFacts(half, ['acct-1']).accounts.map((a) => a.at), [null], '已實現還沒查成過');
  assert.deepEqual(facts.marks, [{ instrument: 'TWSE:000011', mark: 'long' }]);
  assert.deepEqual(facts.received, [{ account: 'acct-1', instrument: 'TWSE:000011', day: '2026-01-15', amount: 1234.5 }]);
  assert.deepEqual(facts.feePlans, [{ account: 'acct-1', from: '2026-01-01', discount: 0.6, minFee: 1, basis: 'auto' }]);
});

test('還抱著、沒有明細的一檔：股名、方向、均價與未實現照庫存清單給，說沒有明細；買進的批不給', async () => {
  const db = await open();
  positionsRound(db, '2026-03-04', [position(), position({ code: '9102', cond: 'MarginTrading' })], [[openLot()], undefined]);
  rebuild(db);
  db.exec("UPDATE instrument SET name = '編的'");
  const facts = readTradingFacts(db, ['acct-1']);
  assert.deepEqual(facts.covered.map((c) => [c.what, c.state]), [['positions', 'lots_missing']]);
  assert.equal(facts.openLots.length, 1);
  assert.deepEqual(facts.positionDays.map((p) => [p.instrument.slice(-4), p.kind, p.direction, p.lots, p.averagePrice, p.unrealized]), [['9101', 'cash', 'long', true, 50, 1000], ['9102', 'margin', 'long', false, 50, 1000]]);
  assert.deepEqual(facts.names.map((n) => n.instrument.slice(-4)), ['9101', '9102']);
});

test('融資有的對得上、有的對不上：對得上的給每一批，對不上的只有庫存清單的數字；同一檔的現股照給', async () => {
  const db = await open();
  // 付出成本只寫自備款，兩檔加上融資金額等於均價乘股數，第三檔差一千元。
  const margin = (code: string, loan: number): [position: ReturnType<typeof position>, lots: ReturnType<typeof openLot>[]] =>
    [position({ code, cond: 'MarginTrading' }), [openLot({ code, cond: 'MarginTrading', price: 20, margintrading_amt: loan, dseq: `M${code}` })]];
  const rows = [margin('9101', 30_000), margin('9102', 30_000), margin('9103', 29_000), [position({ code: '9103' }), [openLot({ code: '9103' })]] as const];
  positionsRound(db, '2026-03-04', rows.map(([p]) => p), rows.map(([, lots]) => [...lots]));
  rebuild(db);
  const facts = readTradingFacts(db, ['acct-1']);
  const of = (x: { instrument: string; kind: string }): string => `${x.instrument.slice(-4)} ${x.kind}`;
  assert.deepEqual(facts.openLots.map((o) => [of(o), o.openPrice]), [['9101 margin', 50], ['9102 margin', 50], ['9103 cash', 50]]);
  assert.deepEqual(facts.positionDays.map((p) => [of(p), p.lots, p.averagePrice, p.unrealized]), [['9101 margin', true, 50, 1000], ['9102 margin', true, 50, 1000], ['9103 cash', true, 50, 1000], ['9103 margin', false, 50, 1000]]);
  assert.deepEqual(facts.covered.map((c) => c.state), ['lots_missing']);
});
