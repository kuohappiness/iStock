// 帳務收集碰到查不到、一直不回、被拒絕、明細不齊時怎麼辦（規格 3.4 第 5～7 點）：和 accounting-collect.test.ts 同一個測試台，拆開是為了一起跑比較快。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { statusLines } from '../src/accounting/collect-report.ts';
import { isRefused } from '../src/accounting/collect.ts';
import { at, collectKit } from './support/collect-kit.ts';

const DATED = "SELECT trading_day, group_concat(query, ' ') FROM (SELECT DISTINCT trading_day, query FROM fetch WHERE account = 'sinopac-S1' AND status = 'ok' AND trading_day IS NOT NULL ORDER BY query) GROUP BY trading_day ORDER BY trading_day";
const only = (type: string) => (a: Record<string, unknown>) => a.account_type === type;

test('可疑的：已實現變少、庫存變空，10 分鐘後用同樣的條件再查一次才採用，不佔失敗的次數', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  await s.tick();
  assert.equal(s.query("SELECT COUNT(*) FROM realized WHERE close_day = '2026-12-28'")[0], '1');
  const { closed } = s.fake;
  s.fake.closed = closed.slice(1);
  s.clock.now = at('2026-12-29T20:00');
  await s.tick();
  let [account] = (await s.status()).accounts;
  assert.equal(account!.suspicious, 1);
  assert.equal(s.query("SELECT COUNT(*) FROM realized WHERE close_day = '2026-12-28'")[0], '1', '先不採用');
  const from = s.fake.requests.length;
  s.clock.now = at('2026-12-29T20:09');
  await s.tick();
  assert.equal(s.asked(from).length, 0);
  s.clock.now = at('2026-12-29T20:11');
  await s.tick();
  assert.deepEqual(s.asked(from).filter((a) => a.what !== 'profit_loss_detail').map((a) => [a.what, a.begin_date, a.end_date]), [['profit_loss', '2026-12-15', '2026-12-29']]);
  [account] = (await s.status()).accounts;
  assert.equal(account!.suspicious, 0);
  assert.equal(s.query("SELECT COUNT(*) FROM realized WHERE close_day = '2026-12-28'")[0], '0', '兩次一樣才採用');
  // 庫存突然變空、已實現看不到對應的平倉：查兩次還是不採用，不會一直登入。
  s.fake.soldOut = true;
  s.clock.now = at('2026-12-30T20:00');
  const before = s.children.length;
  await s.until('2026-12-30T23:59');
  assert.equal(s.children.length - before, 3, '一次每天的、最多再查兩次');
  assert.deepEqual(s.query("SELECT state FROM covered_day WHERE what = 'positions' AND day = '2026-12-30'"), ['suspicious']);
  [account] = (await s.status()).accounts;
  assert.deepEqual(account!.missing[0], { day: '2026-12-30', kinds: [{ kind: 'positions', reason: 'suspicious' }] });
});

test('第一次先核對價格寫法：兩邊不一樣就不往回補、每天的照存；accounting-backfill 放行之後才補', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  // 同一天買的 8801：庫存寫 50，平倉配到的寫 50.004。
  const [[row, lots], ...rest] = s.fake.closed as [(typeof s.fake.closed)[0], ...typeof s.fake.closed];
  s.fake.closed = [[row, [{ ...lots[0], price: 50.004 }]], ...rest];
  await s.tick();
  let status = await s.status();
  assert.deepEqual([status.hold, status.prices, status.accounts[0]!.backfill], [true, { same: 0, near: 1, other: 0 }, 'more']);
  assert.match(statusLines(status).join('\n'), /寫法不同 1/);
  assert.equal(s.query("SELECT COUNT(*) FROM fetch WHERE purpose = 'backfill'")[0], '0');
  s.clock.now = at('2026-12-29T20:00');
  await s.tick();
  assert.equal(s.query("SELECT COUNT(*) FROM fetch WHERE purpose = 'backfill'")[0], '0');
  assert.equal(s.query(DATED).length, 2);
  s.clock.now = at('2026-12-30T12:00');
  await s.call('accounting-backfill');
  s.clock.now = at('2026-12-30T20:00');
  await s.tick();
  status = await s.status();
  assert.deepEqual([status.hold, status.accounts[0]!.backfill], [false, 'done']);
});

test('往回補完才冒出寫法不同的：那一晚重算後狀態就有，不會停下來，重開也馬上有', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  // 第一晚沒有兩邊都看得到的。
  const [[row, lots], ...rest] = s.fake.closed as [(typeof s.fake.closed)[0], ...typeof s.fake.closed];
  s.fake.closed = rest;
  await s.on();
  await s.until('2026-12-28T23:59', 10);
  let status = await s.status();
  assert.deepEqual([status.hold, status.prices, status.accounts[0]!.backfill], [false, { same: 0, near: 0, other: 0 }, 'done']);
  s.fake.closed = [[{ ...row, date: '2026-12-29' }, [{ ...lots[0], price: 50.004 }]], ...rest];
  s.clock.now = at('2026-12-29T20:00');
  await s.tick();
  status = await s.status();
  assert.deepEqual([status.hold, status.prices], [false, { same: 0, near: 1, other: 0 }]);
  assert.match(statusLines(status).join('\n'), /寫法不同 1/);
  await s.restart();
  status = await s.status();
  assert.deepEqual([status.hold, status.prices], [false, { same: 0, near: 1, other: 0 }]);
});

test('買進的批不見了：狀態用文字寫是哪一種，不印代碼', async (t) => {
  const s = await collectKit(t);
  await s.on();
  await s.tick();
  const status = await s.status();
  const codes = ['price_near', 'price_far', 'kind', 'matched', 'day', 'later', 'none', 'unsure', 'held', 'closed', 'both'].map((c) => `moved_${c}`)
    .concat(['old', 'new'].flatMap((side) => [`${side}_on_tick`, `${side}_off_tick`]), 'quantity_same', 'quantity_differs', 'same_kind', 'other_kind', 'sale_that_day', 'sale_none', 'sale_known', 'sale_unclear');
  assert.match(statusLines({ ...status, hold: true, prices: { same: 1, near: 0, other: 0 } }).join('\n'), /往回補停著：當時比到/);
  assert.match(statusLines({ ...status, hold: true, prices: undefined }).join('\n'), /往回補停著：兩邊的價格寫法可能不一樣/);
  const [account] = status.accounts;
  const line = statusLines({ ...status, accounts: [{ ...account!, checks: [{ what: 'open_lots', reason: 'lot_changed', count: 1 }], clues: codes.map((clue) => ({ what: 'open_lots', reason: 'lot_changed', clue, count: 1 })) }] }).find((l) => l.includes('買進的批'))!;
  assert.match(line, /買進的批（不見了、對不到平倉）1：變成價格很接近的一批 1、/);
  assert.doesNotMatch(line, /其他|_/);
  assert.equal(new Set(line.split('：')[1]!.split('、').map((part) => part.trim())).size >= codes.length, true, '每一種的字都不一樣');
  const paid = ['kind_margin', 'paid_more', 'paid_less', 'paid_fits_fee', 'paid_fits_unit_price', 'paid_fits_none', 'paid_fee_missing', 'paid_fits_dividend', 'paid_off_tick', 'paid_fits_loan', 'paid_fits_written', 'paid_loan_empty', 'paid_loan_near', 'paid_list_loan_near', 'paid_tenths_0', 'paid_tenths_9'];
  const other = statusLines({ ...status, accounts: [{ ...account!, checks: [{ what: 'position_lots', reason: 'paid_differs', count: 1 }], clues: paid.map((clue) => ({ what: 'position_lots', reason: 'paid_differs', clue, count: 1 })) }] }).find((l) => l.includes('均價對不上'))!;
  assert.doesNotMatch(other, /其他|_/);
  // 種類不同的、單價是負的，也都有字。
  const more = ['fits_as_listed', 'fits_as_detail', 'fits_both_ways', ...['listed', 'detail'].flatMap((side) => ['negative', 'too_big', 'fee_missing', 'ex_dividend'].map((why) => `${side}_${why}`)), 'detail_too_small', 'listed_too_small', 'repays_loan', 'repays_margin', 'repays_unclear', 'held_as_listed', 'open_tax', 'day_trade', 'offset', 'repays_zero', 'repays_blank', 'cost_thousandths_0', 'cost_thousandths_10', ...['negative', 'positive', 'zero', 'cost'].flatMap((way) => [`price_fits_${way}`, `price_fits_${way}_dividend`])];
  const lots = statusLines({ ...status, accounts: [{ ...account!, checks: [{ what: 'realized_lots', reason: 'other_item', count: 1 }], clues: more.map((clue) => ({ what: 'realized_lots', reason: 'other_item', clue, count: 1 })) }] }).find((l) => l.includes('明細是別種東西'))!;
  assert.doesNotMatch(lots, /其他|_/);
  assert.equal(new Set(lots.split('：')[1]!.split('、')).size >= more.length, true);
  // 每一種部位的讀法：只有種類與份數。
  const rule = (kind: string, ...clues: [string, number][]) => clues.map(([clue, count]) => ({ what: 'paid_rule', reason: kind, clue, count }));
  const read = statusLines({ ...status, accounts: [{ ...account!, clues: [...rule('cash', ['rule_fee_in_none', 1], ['rule_by_example', 1], ['rule_seen', 7], ['rule_matched', 6]), ...rule('margin', ['rule_loan', 1], ['rule_fee_in_both', 1], ['rule_by_tick', 1], ['rule_seen', 2], ['rule_matched', 2])] }] });
  const from = read.indexOf('  還沒賣的批，付出成本的讀法：');
  assert.deepEqual(read.slice(from + 1, from + 3), ['    現股：成本與均價都不含手續費、手續費含不含看不出來、照官方的例子；7 份不同的明細，6 份和均價對得上', '    融資：要加上融資金額才對得上均價、成本與均價都含手續費、手續費是看升降單位知道的；2 份不同的明細，2 份和均價對得上']);
  const moved = statusLines({ ...status, accounts: [{ ...account!, clues: [{ what: 'kind_from_detail', reason: 'short', clue: 'from_short_margin', count: 3 }, { what: 'kind_from_detail', reason: 'short', clue: 'offset_short_margin', count: 2 }, { what: 'kind_from_detail', reason: 'short', clue: 'follows_short_margin', count: 1 }, ...['dividend_zero', 'dividend_blank', 'dividend_given'].map((clue, i) => ({ what: 'margin_dividend', reason: 'margin', clue, count: i + 1 }))] }] });
  assert.ok(moved.includes('  種類照明細算的平倉（清單寫融券、明細寫融資，明細寫著還了融資金額）：3 件'));
  assert.ok(moved.includes('  種類照明細算的平倉（清單寫融券、明細寫融資，融資買、融券賣的當沖）：2 件'));
  assert.ok(moved.includes('  種類照明細算的平倉（清單寫融券、明細寫融資，價差小、跟著別的當沖算）：1 件'));
  assert.ok(moved.includes('  平倉的融資，明細的除權息：寫 0 1 批、沒寫 2 批、有金額 3 批'));
  const all = statusLines({ ...status, accounts: [{ ...account!, clues: rule('short', ...['rule_fee_in_paid', 'rule_fee_in_average', 'rule_dividend', 'rule_by_average', 'rule_by_sale', 'rule_unsure'].map((c): [string, number] => [c, 1])) }] }).find((l) => l.includes('融券：'))!;
  assert.doesNotMatch(all, /其他|_/);
});

test('往回補：券商一直拒絕更早的，三個晚上之後就當成不給了；明細沒查到的之後補', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  s.fake.override = (path, b) => { if (path.endsWith('/profit_loss')) { if (String(b.begin_date) < '2026-10-01') throw 400; } return undefined; };
  s.fake.fail.set('/api/v1/portfolio/profit_loss_detail', { status: 500, times: 1 });
  for (const day of ['2026-12-28', '2026-12-29', '2026-12-30']) { s.clock.now = at(`${day}T20:00`); await s.until(`${day}T23:30`, 10); }
  const [account] = (await s.status()).accounts;
  assert.deepEqual([account!.realized?.from, account!.backfill, account!.missingLots], ['2026-10-01', 'limit', 0]);
  assert.match(statusLines(await s.status()).join('\n'), /往回補：券商不給更早的了（到 2026 年）/);
  const count = s.children.length;
  s.clock.now = at('2026-12-31T20:00');
  await s.until('2026-12-31T23:30', 10);
  assert.equal(s.children.length, count + 1, '之後只有每天的那一次');
});

test('往回補：很早的月份一直查不到（不是明確拒絕）：三個晚上之後不再為它另外登入，每晚順便試一次；查得到了就接著補', async (t) => {
  for (const error of [500, 'shape'] as const) {
    const s = await collectKit(t);
    s.fake.accounts = s.fake.accounts.filter(only('S'));
    await s.on();
    s.fake.override = (path, b) => { if (!path.endsWith('/profit_loss') || String(b.begin_date) >= '2026-10-01') return undefined; if (error === 'shape') return {}; throw error; };
    const nights: number[] = [];
    for (const day of ['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31']) {
      const before = s.children.length;
      s.clock.now = at(`${day}T20:00`);
      await s.until(`${day}T22:00`, 10);
      nights.push(s.children.length - before);
      const [account] = (await s.status()).accounts;
      assert.deepEqual([account!.missingDays, account!.failing, account!.backfill], [0, [], day < '2026-12-30' ? 'more' : 'stuck'], day);
    }
    assert.deepEqual(nights, [3, 3, 1, 1], '第三晚試了一次就知道');
    assert.match(statusLines(await s.status()).join('\n'), error === 500 ? /往回補：查不到更早的（券商回 HTTP 500；到 2026 年），之後的晚上順便再試/ : /往回補：查不到更早的（回應的格式看不懂；到 2026 年）/);
    s.fake.override = undefined;
    s.clock.now = at('2027-01-04T20:00');
    await s.tick();
    assert.equal((await s.status()).accounts[0]!.backfill, 'done');
  }
});

test('往回補停在同一個月三晚：只看那個帳戶、那個月；別的帳戶還在補時不陪著重試；限流與補明細沒查到的不算', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter((a) => a.account_type !== 'H');
  await s.on();
  const accounts = async () => Object.fromEntries((await s.status()).accounts.map((a) => [a.type, a.backfill]));
  // 證券一直停在 2026-09；期貨每晚都多補兩個月。
  let future = '';
  s.fake.override = (path, b) => { if (path.endsWith('/profit_loss') && String(b.end_date) < (b.account_type === 'S' ? '2026-10-01' : future)) throw 500; return undefined; };
  let from = 0;
  for (const [day, until] of [['2026-12-28', '2026-10-01'], ['2026-12-29', '2026-08-01'], ['2026-12-30', '2026-06-01'], ['2026-12-31', '2026-04-01']] as const) {
    from = s.fake.requests.length;
    future = until;
    s.clock.now = at(`${day}T20:00`);
    await s.until(`${day}T22:00`, 10);
  }
  assert.deepEqual(await accounts(), { S: 'stuck', F: 'more' });
  const last = s.asked(from).filter((a) => a.what === 'profit_loss');
  assert.deepEqual([last.filter((a) => a.end_date === '2026-09-30').length, last.filter((a) => a.end_date === '2026-03-31').length], [1, 3]);
  // 證券補過去了，在更早的月份被限流：換了月份就不算停住，限流幾晚都不算。
  s.fake.override = (path, b) => { if (path.endsWith('/profit_loss') && String(b.end_date) < '2025-06-01') throw 429; return undefined; };
  for (const day of ['2027-01-04', '2027-01-05', '2027-01-06', '2027-01-07']) {
    s.clock.now = at(`${day}T20:00`);
    await s.tick();
    assert.equal((await accounts()).S, 'more', day);
  }
});

test('往回補停在同一個月之後：那晚每天的先卡在別的，還是會另外試一次；補得過去就補完', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter((a) => a.account_type !== 'F');
  s.fake.override = (path, b) => { if (path.endsWith('/profit_loss') && String(b.end_date) < '2026-10-01') throw 500; return undefined; };
  await s.on();
  for (const day of ['2026-12-28', '2026-12-29', '2026-12-30']) { s.clock.now = at(`${day}T20:00`); await s.until(`${day}T22:00`, 10); }
  assert.deepEqual((await s.status()).accounts.map((a) => a.backfill), ['stuck', 'stuck']);
  s.fake.override = undefined;
  s.fake.stuck = (path) => path.endsWith('/list_dividends');
  s.clock.now = at('2026-12-31T20:00');
  await s.until('2026-12-31T23:30', 10);
  assert.deepEqual((await s.status()).accounts.map((a) => a.backfill), ['done', 'done']);
});

test('往回補停在同一個月的證券還沒核對價格寫法：別的帳戶補完了也不算核對過，之後照樣擋', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter((a) => a.account_type !== 'H');
  // 平倉在 2026-11，兩邊的價格寫法不同；證券先停在 2026-11，期貨慢慢補完。
  const [row, lots] = s.fake.closed[0]!;
  s.fake.closed = [[{ ...row, date: '2026-11-10' }, [{ ...lots[0]!, price: 50.004 }]]];
  let future = '2026-10-01';
  s.fake.override = (path, b) => { if (path.endsWith('/profit_loss') && String(b.end_date) < (b.account_type === 'S' ? '2026-12-01' : future)) throw 500; return undefined; };
  await s.on();
  for (const day of ['2026-12-28', '2026-12-29', '2026-12-30']) { s.clock.now = at(`${day}T20:00`); await s.until(`${day}T22:00`, 10); future = day === '2026-12-28' ? '2026-08-01' : '2026-06-01'; }
  // 期貨在另外登入的那一次補完。
  s.clock.now = at('2026-12-31T20:00');
  await s.tick();
  future = '2000-01-01';
  await s.until('2026-12-31T22:00', 10);
  assert.deepEqual(Object.fromEntries((await s.status()).accounts.map((a) => [a.type, a.backfill])), { S: 'stuck', F: 'done' });
  s.fake.override = undefined;
  s.clock.now = at('2027-01-04T20:00');
  await s.tick();
  const status = await s.status();
  assert.deepEqual([status.hold, status.prices], [true, { same: 0, near: 1, other: 0 }]);
});

test('往回補停在同一個月，補明細也一直不回：兩種分開記，三晚之後照樣不再另外登入', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  const [row, details] = s.fake.closed[0]!;
  s.fake.closed = [[{ ...row, date: '2026-11-10' }, details]];
  s.fake.override = (path, b) => { if (path.endsWith('/profit_loss') && String(b.end_date) < '2026-10-01') throw 500; return undefined; };
  s.fake.stuck = (path) => path.endsWith('/profit_loss_detail');
  await s.on();
  for (const day of ['2026-12-28', '2026-12-29', '2026-12-30']) { s.clock.now = at(`${day}T20:00`); await s.until(`${day}T22:00`, 10); }
  const [account] = (await s.status()).accounts;
  assert.deepEqual([account!.missingLots, account!.backfill, account!.stuckBy], [1, 'stuck', 'http-500']);
  s.clock.now = at('2026-12-31T12:00');
  assert.equal((await s.call('accounting-backfill') as { accounts: { backfill: string }[] }).accounts[0]!.backfill, 'more', '使用者叫它再補：重新數');
});

test('往回補成功，不會把今天的已實現沒查齊的原因拿掉', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  s.fake.failDetails.add('Cash');
  // 第一次往回補就停，另外登入時才補得過去；明細一直查不到。
  let refuse = true;
  s.fake.override = (path, b) => { if (refuse && path.endsWith('/profit_loss') && String(b.end_date) < '2026-12-01') throw 500; if (path.endsWith('/profit_loss') && b.begin_date === '2026-10-01') throw 500; return undefined; };
  await s.on();
  await s.tick();
  const reasons = async () => (await s.status()).accounts[0]!.failing.map((f) => f.reason);
  assert.deepEqual(await reasons(), ['details']);
  refuse = false;
  s.clock.now = at('2026-12-28T20:21');
  await s.tick();
  assert.deepEqual([(await s.status()).accounts[0]!.realized?.from, await reasons()], ['2026-11-01', ['details']]);
});

test('往回補：很早的那個月被拒絕，不影響今天的已實現：期貨今天的沒查到，當晚照樣再試', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('F'));
  let times = 0;
  s.fake.override = (path, b) => {
    if (path.endsWith('/profit_loss') && String(b.begin_date) < '2026-10-01') throw 400;
    if (path.endsWith('/profit_loss') && b.end_date === '2026-12-29' && ++times === 1) throw 500;
    return undefined;
  };
  await s.on();
  await s.tick();
  s.clock.now = at('2026-12-29T20:00');
  await s.until('2026-12-29T21:00', 5);
  assert.equal(times, 2);
});

test('期貨帳戶一直被券商拒絕（沒簽同意書）：證券的照存，不會每天白登入好幾次', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter((a) => a.account_type !== 'H');
  s.fake.failAccounts.add('7650987');
  await s.on();
  await s.until('2026-12-28T23:59');
  assert.equal(s.children.length, 1);
  assert.equal((await s.status()).accounts.find((a) => a.type === 'S')!.kinds[0]!.days, 1);
});

test('開關：沒驗過的平台、沒有金鑰都打不開；關掉就停下正在查的、關掉 shioaji、刪掉它的檔，之後不再跑', async (t) => {
  const s = await collectKit(t, { supported: false });
  await assert.rejects(s.call('accounting-auto', { on: true }), /還沒在這個平台驗過/);
  await s.tick();
  await s.restart({ supported: true });
  await s.tick();
  assert.equal(s.children.length, 0, '預設是關著的');
  // 打開之後整個資料夾搬到沒驗過的平台：照樣不收集。
  await s.on();
  await s.restart({ supported: false });
  await s.tick();
  assert.deepEqual([s.children.length, (await s.status()).supported], [0, false]);
  assert.match(statusLines(await s.status()).join('\n'), /這個平台不收集/);
  await s.restart({ supported: true });
  await s.on();
  s.fake.hang.add('/api/v1/portfolio/position_unit');
  const running = s.tick();
  while (!s.fake.requests.some((r) => r.path.endsWith('/position_unit'))) await new Promise((r) => setTimeout(r, 10));
  assert.equal((await s.status()).running?.progress, 'sinopac-S1：每天的');
  const off = await s.call('accounting-auto', { on: false });
  assert.deepEqual([off.on, off.running, off.last?.reason], [false, undefined, 'cancelled']);
  await running;
  assert.ok(s.children.every((c) => c.exitCode !== null || c.signalCode !== null));
  assert.ok(!existsSync(`${s.shioajiDir}/logs`));
  await s.until('2026-12-28T21:00', 30);
  assert.equal(s.children.length, 1);
  // 自己關掉的不算失敗：再打開馬上接著查。
  s.fake.hang.clear();
  s.clock.now = at('2026-12-28T20:01');
  await s.call('accounting-auto', { on: true });
  await s.idle();
  const { last } = await s.status();
  assert.deepEqual([s.children.length, last?.reason, last?.detail], [2, 'ok', undefined]);
  const empty = await collectKit(t);
  await empty.vault.set('sinopac-accounting.api-key', '-'); // leak-ok: 保管處裡的名稱，不是金鑰
  await empty.restart({ vault: () => ({ names: () => [], get: () => undefined, set: async () => {} }) });
  await assert.rejects(empty.call('accounting-auto', { on: true }), /沒有帳務的金鑰/);
});

test('查到的時候已經不是那一天的：過了 15:00 才回來的期貨庫存、過了午夜才回來的餘額都不存，記成太晚', async (t) => {
  const s = await collectKit(t);
  s.clock.now = at('2026-12-24T20:00');
  await s.on();
  await s.tick();
  s.clock.now = at('2026-12-28T14:56');
  s.fake.override = (path, b) => { if (path.endsWith('/margin') || (path.endsWith('/account_balance') && b.account_type === 'S')) s.clock.now += 10 * 60_000; return undefined; };
  await s.tick();
  assert.deepEqual(s.query("SELECT COUNT(*) FROM fetch WHERE trading_day = '2026-12-28'"), ['0']);
  s.clock.now = at('2026-12-28T23:55');
  await s.tick();
  assert.deepEqual(s.query("SELECT DISTINCT account, query FROM fetch WHERE trading_day = '2026-12-28' ORDER BY 1, 2"), ['sinopac-S1 position_lots', 'sinopac-S1 positions'].slice(1), '庫存過了午夜還是那一天的');
  s.clock.now = at('2026-12-29T12:00');
  const { accounts } = await s.status();
  assert.deepEqual(accounts.map((a) => [a.alias, a.missing[0]]), [
    ['sinopac-F1', { day: '2026-12-28', kinds: [{ kind: 'margin', reason: 'tooLate' }, { kind: 'positions', reason: 'tooLate' }] }], ['sinopac-H1', undefined],
    ['sinopac-S1', { day: '2026-12-28', kinds: [{ kind: 'balance', reason: 'tooLate' }, { kind: 'settlements', reason: 'tooLate' }] }],
  ]);
});

test('往回補一個晚上最多一個鐘頭：時間到了今晚就停，下一個晚上接著', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  s.fake.override = (path, b) => { if (path.endsWith('/profit_loss') && String(b.end_date) < '2026-12-14') s.clock.now += 10 * 60_000; return undefined; };
  await s.tick();
  const from = async () => (await s.status()).accounts[0]!.realized!.from;
  assert.equal(await from(), '2026-07-01', '10 分鐘一個月，補了 6 個月');
  await s.until('2026-12-28T23:59');
  assert.deepEqual([s.children.length, await from()], [1, '2026-07-01']);
  s.clock.now = at('2026-12-29T20:00');
  await s.tick();
  assert.equal(await from(), '2026-01-01');
});

test('明細：連續 3 筆查不到就先不查了、之後再試；內容一樣的好幾筆缺一筆就整組查；0 股的沒有明細', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  const row = (id: number, quantity: number) => ({ id, code: `880${id + 1}`, direction: 'Buy', cond: 'Cash', quantity, price: 50, last_price: 60, pnl: 1, yd_quantity: quantity, margin_purchase_amount: 0, collateral: 0, short_sale_margin: 0, interest: 0 });
  const lotOf = (b: Record<string, unknown>) => [{ date: '2026-11-02', code: `880${Number(b.detail_id) + 1}`, quantity: 1000, price: 50, last_price: 60, dseq: 'A1', direction: 'Buy', pnl: 1, currency: 'TWD', fee: 1, cond: 'Cash', ex_dividends: 0, interest: 0, margintrading_amt: 0, collateral: 0 }];
  let broken = true;
  s.fake.override = (path, b) => {
    if (path.endsWith('/position_unit')) return [row(0, 0), ...[1, 2, 3, 4, 5].map((id) => row(id, 1000))];
    if (path.endsWith('/position_detail')) { if (broken) throw 500; return lotOf(b); }
    // 10-15 有兩筆一模一樣的當沖：第二筆的明細查不到。
    if (path.endsWith('/profit_loss_detail') && broken && b.detail_id === 1) throw 500;
    return undefined;
  };
  await s.tick();
  assert.deepEqual(s.asked().filter((a) => a.what === 'position_detail').map((a) => a.detail_id), [1, 2, 3]);
  const [account] = (await s.status()).accounts;
  assert.deepEqual([account!.kinds.find((k) => k.kind === 'positions')!.days, account!.missingLots], [0, 1], '缺明細的不算存到');
  broken = false;
  const from = s.fake.requests.length;
  s.clock.now += 6 * 60_000;
  await s.tick();
  assert.deepEqual(s.asked(from).filter((a) => a.what === 'position_detail').map((a) => a.detail_id), [1, 2, 3, 4, 5]);
  assert.equal((await s.status()).accounts[0]!.kinds.find((k) => k.kind === 'positions')!.days, 1);
  const again = s.fake.requests.length;
  s.clock.now = at('2026-12-29T20:00');
  await s.tick();
  assert.equal((await s.status()).accounts[0]!.missingLots, 0);
  assert.deepEqual(s.asked(Math.min(from, again)).filter((a) => a.what === 'profit_loss_detail').map((a) => a.detail_id), [0, 1], '兩筆分不出誰是誰，一起查');
});

test('餘額帶著錯誤訊息的不算查到；停了三個月、第一段就查不到的，後面的不查：不留洞', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  s.clock.now = at('2026-09-30T20:00');
  s.fake.override = (path) => (path.endsWith('/account_balance') ? { acc_balance: 0, date: '', errmsg: 'account 7654321 not ready' } : undefined);
  await s.tick();
  const [account] = (await s.status()).accounts;
  assert.deepEqual([account!.kinds[0]!.days, account!.realized!.through], [0, '2026-09-30']);
  assert.ok(!s.logs.join('').includes('not ready') && !s.files(`${s.dataDir}/accounting`).includes('not ready'));
  s.clock.now = at('2026-12-28T20:00');
  s.fake.override = (path, b) => { if (path.endsWith('/profit_loss') && b.begin_date === '2026-10-01') throw 500; return undefined; };
  const from = s.fake.requests.length;
  await s.tick();
  assert.deepEqual(s.asked(from).filter((a) => a.what === 'profit_loss' && String(a.begin_date) >= '2026-10-01').map((a) => a.begin_date), ['2026-10-01']);
  assert.equal((await s.status()).accounts[0]!.realized!.through, '2026-09-30');
});

test('每次查詢隔半秒以上', async (t) => {
  // 替身不真的等，只記要等多久：這次送到的時間，減掉上次送出的時間，加上中間說要等的，就是真的會隔多久。
  // 上次什麼時候送出看不到，用它前一件事的時間（只會早一點）。機器慢、一次查詢自己就超過半秒的，不用再等。
  const line: { at: number; asked?: boolean; sleep?: number }[] = [];
  const s = await collectKit(t, { sleep: async (ms) => { line.push({ at: performance.now(), sleep: ms }); } });
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  s.fake.override = (path) => { line.push({ at: performance.now(), asked: path.startsWith('/api/v1/portfolio/') }); return undefined; };
  await s.on();
  await s.tick();
  const asked = line.flatMap((x, i) => (x.asked ? [i] : []));
  const gaps = asked.slice(1).map((i, n) => line[i]!.at - line[asked[n]! - 1]!.at + line.slice(asked[n]!, i).reduce((ms, x) => ms + (x.sleep ?? 0), 0));
  assert.equal(asked.length, s.asked().length);
  assert.ok(gaps.length > 20 && gaps.every((ms) => ms > 499), `最短隔了 ${Math.min(...gaps)} 毫秒`);
  // 也不會等太久；最後一次是登出之後等連線退回去。
  assert.ok(line.slice(0, -1).every(({ sleep = 0 }) => sleep <= 550));
});

test('狀態不說「沒有缺」：晚上才開的期貨帳戶、整晚查不到的複委託、一直沒輪到的帳戶', async (t) => {
  const s = await collectKit(t);
  await s.on();
  s.fake.override = (path, b) => { if (path.endsWith('/account_balance') && b.account_type === 'H') throw 500; return undefined; };
  for (const day of ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24']) { s.clock.now = at(`${day}T20:00`); await s.tick(); }
  const status = await s.status();
  const [f, h] = [status.accounts.find((a) => a.type === 'F')!, status.accounts.find((a) => a.type === 'H')!];
  assert.deepEqual(f.missing.map((m) => m.day), ['2026-12-24', '2026-12-23', '2026-12-22'], '第一天晚上才第一次看到這個帳戶，不算');
  assert.deepEqual(h.failing, [{ kind: 'balance', reason: 'http-500' }]);
  assert.match(statusLines(status).join('\n'), /上一次沒查到：餘額（券商回 HTTP 500）/);
  const t2 = await collectKit(t);
  await t2.on();
  t2.fake.hang.add('/api/v1/portfolio/margin');
  t2.fake.hang.add('/api/v1/portfolio/account_balance');
  await t2.tick();
  assert.deepEqual((await t2.status()).notYet.map((a) => a.alias), ['sinopac-F1', 'sinopac-H1', 'sinopac-S1']);
});

test('往回補被拒絕：不同的月份、中間補得過去的不算；同一個月三個晚上才算券商不給', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  let refuse = '';
  s.fake.override = (path, b) => { if (path.endsWith('/profit_loss') && b.begin_date === refuse) { refuse = ''; throw 400; } return undefined; };
  for (const [day, month] of [['2026-12-21', '2026-08-01'], ['2026-12-22', '2026-05-01'], ['2026-12-23', '2026-02-01']] as const) {
    s.clock.now = at(`${day}T20:00`);
    refuse = month;
    await s.tick();
    // 同一晚再試就補得過去，但只補到下一個要拒絕的月份以前。
    s.clock.now = at(`${day}T20:21`);
    refuse = day === '2026-12-21' ? '2026-05-01' : day === '2026-12-22' ? '2026-02-01' : '';
    await s.tick();
  }
  assert.equal((await s.status()).accounts[0]!.backfill, 'done');
});

test('伺服器剛開、問不到看盤那支有幾條連線：先等，不登入；五分鐘還問不到才照跑', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  s.clock.now = at('2026-12-28T20:10');
  s.links.count = () => undefined;
  s.begin();
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual([s.children.length, (await s.status()).waiting], [0, 'market']);
  s.clock.now += 2 * 60_000;
  s.links.count = () => 5;
  await s.tick();
  assert.deepEqual([s.children.length, (await s.status()).waiting], [0, 'connections'], '接好之後看得到滿了');
  s.links.count = () => undefined;
  s.clock.now += 6 * 60_000;
  await s.tick();
  assert.equal(s.children.length, 1);
});

test('整晚連線都滿：隔天寫的原因是連線，不是沒開', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  await s.tick();
  s.links.count = () => 5;
  s.clock.now = at('2026-12-29T20:00');
  await s.until('2026-12-30T10:00', 30);
  assert.deepEqual((await s.status()).accounts[0]!.missing[0], { day: '2026-12-29', kinds: ['balance', 'settlements', 'positions'].map((kind) => ({ kind, reason: 'connections' })) });
});

test('某一種一直不回：下一次排到最後，別的種類、別的帳戶都存得到；一筆明細一直不回：前後的明細都存得到', async (t) => {
  const s = await collectKit(t);
  await s.on();
  // 券商那邊沒回（不是斷線）：請求一直掛著，1 秒後逾時。
  s.fake.stuck = (path, b) => path.endsWith('/position_unit') && b.account_type === 'S';
  await s.tick();
  assert.equal((await s.status()).last?.reason, 'timeout');
  s.clock.now += 6 * 60_000;
  await s.tick();
  let status = await s.status();
  assert.deepEqual(status.accounts.map((a) => `${a.alias} ${a.realized !== undefined} ${a.kinds.map((k) => k.days).join('')}`), ['sinopac-F1 true 00', 'sinopac-H1 true 111', 'sinopac-S1 true 110']);
  assert.equal(status.last?.reason, 'timeout');
  // 隔天多了三筆平倉，中間那筆的明細不回（清單的第 0 筆是前一天的，已經齊了）。
  const rows = ['8811', '8812', '8813'].map((code): (typeof s.fake.closed)[0] => [{ ...s.fake.closed[0]![0], code }, [{ ...s.fake.closed[0]![1][0], code }]]);
  s.fake.closed = [s.fake.closed[0]!, ...rows.map(([r, l]): (typeof s.fake.closed)[0] => [{ ...r, date: '2026-12-29' }, l]), ...s.fake.closed.slice(1)];
  s.fake.stuck = (path, b) => path.endsWith('/profit_loss_detail') && b.detail_id === 2;
  s.clock.now = at('2026-12-29T20:00');
  await s.tick();
  assert.deepEqual(s.query("SELECT i.symbol, r.lots_complete FROM realized r JOIN instrument i ON i.instrument = r.instrument WHERE close_day = '2026-12-29' ORDER BY 1"), ['8811 1', '8812 0', '8813 0']);
  s.clock.now = at('2026-12-30T20:00');
  await s.tick();
  assert.deepEqual(s.query("SELECT i.symbol, r.lots_complete FROM realized r JOIN instrument i ON i.instrument = r.instrument WHERE close_day = '2026-12-29' ORDER BY 1"), ['8811 1', '8812 0', '8813 1']);
  status = await s.status();
  assert.equal(status.accounts.find((a) => a.type === 'S')!.missingLots, 1);
});

test('對照裡有、登入後沒看到的帳戶：一段只登入一次，狀態寫出來；別的帳戶照查', async (t) => {
  const s = await collectKit(t);
  await s.on();
  await s.tick();
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  s.clock.now = at('2026-12-29T14:45');
  const before = s.children.length;
  await s.until('2026-12-30T08:45');
  assert.equal(s.children.length - before, 3, '14:45、20:00、隔天早上各一次');
  const status = await s.status();
  assert.deepEqual(status.accounts.find((a) => a.type === 'F')!.missing[0], { day: '2026-12-29', kinds: [{ kind: 'margin', reason: 'notListed' }, { kind: 'positions', reason: 'notListed' }] });
  assert.deepEqual(s.query(DATED).at(-1), '2026-12-29 balance positions settlements');
  assert.match(statusLines(status).join('\n'), /登入後沒看到這個帳戶/);
});

test('每天的重試不會一再往回補：一晚還是最多三次', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  s.fake.fail.set('/api/v1/portfolio/settlements', { status: 500 });
  s.fake.override = (path, b) => { if (path.endsWith('/profit_loss') && String(b.end_date) < '2026-12-14') s.clock.now += 10 * 60_000; return undefined; };
  await s.until('2026-12-29T00:00');
  assert.equal((await s.status()).accounts[0]!.realized!.from, '2026-07-01', '補了 60 分鐘就停');
});

test('可疑的，晚上和隔天早上合起來最多再查兩次', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  await s.tick();
  s.fake.soldOut = true;
  s.clock.now = at('2026-12-29T20:00');
  const before = s.children.length;
  await s.until('2026-12-30T08:45');
  assert.equal(s.children.length - before, 3);
});

test('庫存整批看不懂：原文存了就不再重查，狀態寫看不懂；資料庫壞了不會每半分鐘重開', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  s.fake.override = (path) => (path.endsWith('/position_unit') ? [{ id: 0, code: '8801', direction: '買', quantity: 1000, price: 50, last_price: 60, pnl: 1, yd_quantity: 0, cond: '不認得', margin_purchase_amount: 0, collateral: 0, short_sale_margin: 0, interest: 0 }]
    : path.endsWith('/position_detail') ? [{ date: '2026-11-02', code: '8801', quantity: 1000, price: 50, last_price: 60, dseq: 'A1', direction: '買', pnl: 1, currency: 'TWD', fee: 1, cond: '不認得', ex_dividends: 0, interest: 0, margintrading_amt: 0, collateral: 0 }] : undefined);
  await s.until('2026-12-29T08:45');
  assert.equal(s.children.length, 1);
  const status = await s.status();
  assert.ok(status.accounts[0]!.unreadable > 0);
  assert.match(statusLines(status).join('\n'), /看不懂、沒有採用的：\d+ 件/);
  await s.restart();
  const { writeFileSync } = await import('node:fs');
  for (const f of readdirSync(`${s.dataDir}/accounting`)) if (f.startsWith('accounting.sqlite')) writeFileSync(`${s.dataDir}/accounting/${f}`, 'not a database at all'.repeat(100));
  const logged = () => s.logs.filter((l) => l.includes('accounting.db-failed')).length;
  s.clock.now = at('2026-12-29T20:00');
  for (let i = 0; i < 20; i++) { await s.tick(); s.clock.now += 30_000; }
  assert.equal(logged(), 2, '10 分鐘裡兩次');
});

test('餘額上寫的日期不是那一天、交割款是空的：照存，狀態講出來', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  s.fake.today = () => '2026-12-24 20:00:01';
  s.fake.override = (path) => (path.endsWith('/settlements') ? [] : undefined);
  await s.tick();
  const status = await s.status();
  assert.deepEqual(status.changes.map((c) => [c.kind, c.why]), [['balance', 'day'], ['settlements', 'empty']]);
  assert.match(statusLines(status).join('\n'), /證券的餘額：上面的日期不是那一天/);
  assert.deepEqual(status.accounts[0]!.kinds.map((k) => k.days), [1, 1, 1]);
});

test('券商明確拒絕的那一種，別種重試時也不再問；沒登入好、逾時這類的會再試', async (t) => {
  assert.deepEqual(['http-400', 'http-406', 'http-422', 'http-401', 'http-403', 'http-404', 'http-408', 'http-429', 'http-500', 'shape'].map(isRefused), [true, true, true, false, false, false, false, false, false, false]);
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter((a) => a.account_type !== 'H');
  s.fake.failAccounts.add('7650987');
  s.fake.fail.set('/api/v1/portfolio/settlements', { status: 500 });
  await s.on();
  await s.until('2026-12-28T23:59');
  assert.deepEqual([s.children.length, s.asked().filter((a) => a.account_id === '7650987').length], [6, 1]);
});

test('有一筆明細對不上、又有一筆一直不回：這一輪不存', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  s.fake.override = (path, b) => (path.endsWith('/position_detail') && b.detail_id === 0 ? [{ date: '2026-11-03', code: '8802', quantity: 300, price: 123.5, dseq: 'X', direction: 'Buy', cond: 'Cash' }] : undefined);
  s.fake.stuck = (path, b) => path.endsWith('/position_detail') && b.detail_id === 2;
  await s.tick();
  assert.deepEqual(s.query("SELECT COUNT(*) FROM fetch WHERE query LIKE 'position%'"), ['0']);
});

test('清單和它的明細一起存：有一筆存不進去，整份都沒有', async (t) => {
  const s = await collectKit(t);
  const { openAccountingDb } = await import('../src/accounting/db.ts');
  const db = await openAccountingDb(s.dbFile, () => {});
  const base = { source: 'sinopac', account: 'sinopac-S1', accountType: 'securities', unit: 'Share', purpose: 'daily', clientVersion: '1', fetchedAt: 1_800_000_000_000_000 } as const;
  const list = { ...base, query: 'positions', tradingDay: '2026-12-28', text: '[{"id":0,"code":"8801"}]' } as const;
  const lot = { ...base, query: 'position_lots', text: '[]' } as const;
  await assert.rejects(db.call('save', { list, lots: [{ seq: 0, fetch: lot }, { seq: 5, fetch: lot }], identities: [{ real: '7654321', alias: 'sinopac-S1' }] }), /TypeError/);
  await db.close();
  assert.deepEqual(s.query('SELECT COUNT(*) FROM fetch'), ['0']);
});

test('資料庫打不開時不接受確認：不然認得的帳戶全部被清掉', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  await s.tick();
  await s.restart();
  const { writeFileSync } = await import('node:fs');
  for (const f of readdirSync(`${s.dataDir}/accounting`)) if (f.startsWith('accounting.sqlite')) writeFileSync(`${s.dataDir}/accounting/${f}`, 'not a database at all'.repeat(100));
  s.clock.now = at('2026-12-29T12:00');
  const { accept } = await s.confirming();
  await assert.rejects(accept({}), /打不開/);
  assert.equal(s.vault.get('sinopac-accounting.account-s1'), '9X9Z|7654321');
});

test('兩種都卡住過：輪流問，不會只問前面那一種；逾時的那一種寫在狀態裡', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  const names = { balance: '/account_balance', settlements: '/settlements' };
  const night = async (day: string, always: keyof typeof names, first: keyof typeof names) => {
    let once = true;
    s.fake.stuck = (path) => path.endsWith(names[always]) || (path.endsWith(names[first]) && once && !(once = false));
    s.clock.now = at(`${day}T20:00`);
    await s.until(`${day}T21:10`);
    assert.deepEqual(s.query(`SELECT DISTINCT query FROM fetch WHERE trading_day = '${day}' ORDER BY 1`), [first, 'positions'].sort());
    assert.deepEqual((await s.status()).accounts[0]!.failing, [{ kind: always, reason: 'timeout' }]);
  };
  await night('2026-12-28', 'balance', 'settlements');
  // 上一晚的都查到了再來一次，換另一種一直不回。
  s.fake.stuck = undefined;
  s.clock.now = at('2026-12-29T20:00');
  await s.tick();
  await night('2026-12-30', 'settlements', 'balance');
});

test('複委託的股利一直不回：已實現照查、往回補照做', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('H'));
  await s.on();
  s.fake.stuck = (path) => path.endsWith('/list_dividends');
  await s.tick();
  let [h] = (await s.status()).accounts;
  assert.deepEqual([h!.realized !== undefined, h!.failing], [true, [{ kind: 'dividends', reason: 'timeout' }]]);
  s.clock.now += 6 * 60_000;
  await s.tick();
  [h] = (await s.status()).accounts;
  assert.equal(h!.backfill, 'done');
});

test('往回補：一個帳戶查不到，別的照補，明細也照補', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter((a) => a.account_type !== 'F');
  // 融券那一筆（2024-12）先查不到，之後好了。
  s.fake.failDetails.add('ShortSelling');
  s.fake.override = (path, b) => { if (path.endsWith('/profit_loss') && b.account_type === 'H' && String(b.end_date) < '2026-12-01') throw 500; return undefined; };
  await s.on();
  await s.tick();
  assert.equal((await s.status()).accounts.find((a) => a.type === 'S')!.missingLots, 1);
  const missing = () => s.query("SELECT DISTINCT substr(close_day, 1, 7) FROM realized WHERE lots_complete = 0 ORDER BY 1");
  assert.deepEqual(missing(), ['2024-12']);
  s.fake.failDetails.clear();
  s.clock.now = at('2026-12-29T20:00');
  await s.tick();
  assert.deepEqual(missing(), []);
});

test('平倉明細的補查：一個月一直不回，下一次別的月份先補', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  s.fake.failDetails.add('ShortSelling').add('Cash');
  await s.on();
  await s.tick();
  const missing = () => s.query("SELECT DISTINCT substr(close_day, 1, 7) FROM realized WHERE lots_complete = 0 ORDER BY 1");
  assert.deepEqual(missing(), ['2024-12', '2026-10', '2026-12']);
  s.fake.failDetails.clear();
  // 2026-10 有兩筆，別的月份只有一筆：清單問的是哪個月，看最後一次清單。
  let month = '';
  s.fake.stuck = (path, b) => { if (path.endsWith('/profit_loss')) month = String(b.begin_date).slice(0, 7); return path.endsWith('/profit_loss_detail') && month === '2026-10'; };
  s.clock.now = at('2026-12-29T20:00');
  await s.tick();
  assert.deepEqual(missing(), ['2024-12', '2026-10']);
  s.clock.now = at('2026-12-30T20:00');
  await s.tick();
  assert.deepEqual(missing(), ['2026-10']);
});

test('交割款天天是空的：狀態只列一行；登入後先沒看到、後來看到的帳戶，同一晚照查', async (t) => {
  const s = await collectKit(t);
  const all = s.fake.accounts;
  await s.on();
  // 第一天換了欄位名稱，之後都是空的：兩件事，各列一行。
  s.fake.override = (path, b) => (path.endsWith('/settlements') && b.account_type === 'S' ? [{ day: '2026-12-28', amount: 1, T: 0 }] : undefined);
  await s.tick();
  s.fake.override = (path) => (path.endsWith('/settlements') ? [] : undefined);
  s.fake.accounts = all.filter(only('F'));
  s.clock.now = at('2026-12-29T20:00');
  s.fake.fail.set('/api/v1/portfolio/profit_loss', { status: 500, times: 1 });
  await s.tick();
  assert.equal((await s.status()).accounts.find((a) => a.type === 'S')!.failing.length, 4);
  // 看得到了，可是還沒查完 shioaji 就結束：原因拿掉，之後照樣再試。
  s.fake.accounts = [all[1]!, all[2]!, all[0]!];
  let once = true;
  s.fake.stuck = (path, b) => { if (!once || !path.endsWith('/account_balance') || b.account_type !== 'S') return false; once = false; s.children.at(-1)!.kill('SIGKILL'); return true; };
  await s.until('2026-12-29T21:10');
  let status = await s.status();
  assert.deepEqual([status.accounts.find((a) => a.type === 'S')!.failing, s.query(DATED).at(-1)], [[], '2026-12-29 balance positions settlements']);
  s.clock.now = at('2026-12-30T20:00');
  await s.tick();
  status = await s.status();
  assert.deepEqual(status.changes.map((c) => `${c.type} ${c.field} ${c.why} ${c.day}`), ['S date undefined 2026-12-28', 'S date empty 2026-12-29']);
});

test('複委託的餘額晚上沒查到、隔天早上那一段不再問它：狀態還是寫得出來', async (t) => {
  const s = await collectKit(t);
  await s.on();
  s.fake.override = (path, b) => { if (b.account_type === 'H' ? /\/(account_balance|profit_loss)$/.test(path) : path.endsWith('/settlements') || (path.endsWith('/position_unit') && s.clock.now < at('2026-12-29T00:00'))) throw 500; return undefined; };
  await s.until('2026-12-29T08:45');
  const status = await s.status();
  assert.match(statusLines(status).join('\n'), /sinopac-H1[^]*上一次沒查到：餘額（券商回 HTTP 500）、已實現（券商回 HTTP 500）\n  已實現：還沒查到過/);
  assert.deepEqual(status.accounts.find((a) => a.type === 'S')!.failing, [{ kind: 'settlements', reason: 'http-500' }], '庫存隔天早上補到了，不列');
});

test('往回補：最近三個月的明細一直查不到，更早的下一次輪得到；往回補一直卡在某個月，明細照補', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter((a) => a.account_type !== 'F');
  const [row, details] = s.fake.closed[0]!;
  s.fake.closed = ['2026-11-10', '2026-10-15', '2026-09-10', '2026-08-10'].map((date, i): (typeof s.fake.closed)[0] => [{ ...row, date, cond: i < 3 ? 'Cash' : 'ShortSelling' }, details.map((d) => ({ ...d, cond: i < 3 ? 'Cash' : 'ShortSelling' }))]);
  s.fake.failDetails.add('Cash').add('ShortSelling');
  // 往回補到 2026-07 就一直不回。
  s.fake.stuck = (path, b) => path.endsWith('/profit_loss') && b.account_type === 'S' && b.end_date === '2026-07-31';
  await s.on();
  await s.tick();
  const missing = async () => (await s.status()).accounts.find((a) => a.type === 'S')!.missingLots;
  assert.equal(await missing(), 4);
  assert.deepEqual((await s.status()).accounts.find((a) => a.type === 'S')!.failing.filter((f) => f.reason === 'timeout'), [], '往回補卡住不算每天的沒查到');
  s.fake.failDetails.delete('ShortSelling');
  for (const day of ['2026-12-29', '2026-12-30']) { s.clock.now = at(`${day}T20:00`); await s.tick(); }
  assert.equal(await missing(), 3);
  // 都好了：卡住的紀錄清掉。
  s.fake.stuck = undefined;
  s.fake.failDetails.clear();
  await s.until('2026-12-30T21:30');
  s.clock.now = at('2026-12-31T20:00');
  await s.tick();
  assert.deepEqual([await missing(), (JSON.parse(readFileSync(s.stateFile, 'utf8')) as { stalled: string[] }).stalled], [0, []]);
});

test('往回補：兩個帳戶都被券商拒絕，各記各的；明細這次補到了，原因就不再列', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter((a) => a.account_type !== 'F');
  s.fake.override = (path, b) => { if (path.endsWith('/profit_loss') && String(b.end_date) < '2026-10-01') throw 400; return undefined; };
  s.fake.failDetails.add('Cash');
  s.fake.fail.set('/api/v1/portfolio/settlements', { status: 500, times: 2 });
  await s.on();
  await s.tick();
  assert.ok((await s.status()).accounts.find((a) => a.type === 'S')!.failing.some((f) => f.reason === 'details'));
  s.fake.failDetails.clear();
  await s.until('2026-12-28T21:30');
  assert.deepEqual((await s.status()).accounts.map((a) => a.failing.filter((f) => f.kind !== 'realized' || f.reason === 'details')), [[], []]);
  await s.until('2026-12-30T21:30', 15);
  assert.deepEqual((await s.status()).accounts.map((a) => a.backfill), ['limit', 'limit']);
});

test('一筆明細卡住、回來時又過了時間：這一次就停，不用同一支接著查', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  s.fake.stuck = (path) => { if (!path.endsWith('/position_detail')) return false; s.clock.now = at('2026-12-29T09:30'); return true; };
  await s.tick();
  assert.deepEqual([(await s.status()).last?.reason, s.asked().at(-1)!.what], ['timeout', 'position_detail']);
});
