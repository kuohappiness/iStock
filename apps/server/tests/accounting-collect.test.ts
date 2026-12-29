// 帳務每天的收集（src/accounting/ 的 collector、collect、db；docs/tasks/accounting.md 第 2 段的 AC-2-1～2-9）：假時鐘、假的帳務 shioaji（虛構帳務），真的資料庫與子程序。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { statusLines } from '../src/accounting/collect-report.ts';
import { isRefused } from '../src/accounting/collect.ts';
import { at, collectKit } from './support/collect-kit.ts';
import { FAKE_PERSON } from './support/fake-accounting.ts';

const DATED = "SELECT trading_day, group_concat(query, ' ') FROM (SELECT DISTINCT trading_day, query FROM fetch WHERE account = 'sinopac-S1' AND status = 'ok' AND trading_day IS NOT NULL ORDER BY query) GROUP BY trading_day ORDER BY trading_day";
const LATE = 'SELECT DISTINCT trading_day, late FROM v_position_day ORDER BY trading_day';
const only = (type: string) => (a: Record<string, unknown>) => a.account_type === type;

test('AC-2-1 兩週：每個交易日一份，證券只在 20:30 查一次，有期貨帳戶的多跑 14:45，休市日沒有；晚上沒開的隔天早上補，開盤後才開的記成缺', async (t) => {
  const s = await collectKit(t);
  await s.on();
  s.clock.now = at('2026-12-14T14:40');
  const runs: string[] = [];
  const watch = async (from: string, to: string) => {
    s.clock.now = at(from);
    for (; s.clock.now < at(to); s.clock.now += 5 * 60_000) {
      const before = s.children.length;
      await s.tick();
      if (s.children.length > before) runs.push(new Date(s.clock.now + 8 * 3_600_000).toISOString().slice(5, 16).replace('T', ' '));
    }
  };
  await watch('2026-12-14T14:40', '2026-12-17T14:00');
  // 17 日晚上沒開，隔天 08:00 打開：補得到庫存與已實現。21 日晚上沒開，隔天 10:00 才打開：庫存也沒有了。
  await watch('2026-12-18T08:00', '2026-12-21T16:00');
  await watch('2026-12-22T10:00', '2026-12-26T00:00');
  assert.deepEqual(runs, [
    '12-14 20:30', '12-15 14:45', '12-15 20:30', '12-16 14:45', '12-16 20:30', '12-18 08:00', '12-18 14:45', '12-18 20:30', '12-21 14:45',
    '12-22 14:45', '12-22 20:30', '12-23 14:45', '12-23 20:30', '12-24 14:45', '12-24 20:30',
  ], '第一天 14:45 還不知道有期貨帳戶；12-19、12-20 週末與 12-25 休市沒有');
  const all = ['balance', 'positions', 'settlements'].join(' ');
  assert.deepEqual(s.query(DATED), [`2026-12-14 ${all}`, `2026-12-15 ${all}`, `2026-12-16 ${all}`, '2026-12-17 positions', `2026-12-18 ${all}`, `2026-12-22 ${all}`, `2026-12-23 ${all}`, `2026-12-24 ${all}`]);
  assert.deepEqual(s.query(LATE).filter((r) => r.endsWith(' 1')), ['2026-12-17 1']);
  assert.deepEqual(s.query("SELECT DISTINCT trading_day FROM fetch WHERE account = 'sinopac-F1' AND query = 'positions' ORDER BY 1"), ['2026-12-15', '2026-12-16', '2026-12-18', '2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24']);
  assert.deepEqual(s.query("SELECT COUNT(*), MIN(day), MAX(day) FROM covered_day WHERE what = 'realized' AND state = 'ok' AND day >= '2026-12-14'"), ['11 2026-12-14 2026-12-24'], '已實現每一天都補齊了');
  const status = await s.status();
  const stock = status.accounts.find((a) => a.alias === 'sinopac-S1')!;
  const missed = ['balance', 'settlements'].map((kind) => ({ kind, reason: 'notRun' }));
  assert.deepEqual(stock.missing, [{ day: '2026-12-21', kinds: [...missed, { kind: 'positions', reason: 'notRun' }] }, { day: '2026-12-17', kinds: missed }]);
  assert.deepEqual(status.accounts.find((a) => a.type === 'F')!.missing.map((m) => m.day), ['2026-12-17']);
  assert.equal(status.next, at('2026-12-28T20:30'));
  assert.match(statusLines(status).join('\n'), /缺 2 天：\n {4}2026-12-21：餘額（沒有查（伺服器沒開，或開關關著））/);
});

test('AC-2-1 沒有期貨帳戶的只跑 20:30；已經有的那天，隔天早上再查不會被蓋掉', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  s.clock.now = at('2026-12-15T14:40');
  await s.until('2026-12-16T21:00');
  assert.equal(s.children.length, 2);
  await s.until('2026-12-17T08:44');
  assert.equal(s.children.length, 2, '都有了，早上不查');
  assert.deepEqual(s.query(LATE), ['2026-12-15 0', '2026-12-16 0']);
});

test('AC-2-2 往回補到一半結束，重開後接著補；補完再跑一次，整理層不變；明細齊的不重查', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  s.clock.now = at('2026-12-28T20:30');
  // 補到 2025-08 時 shioaji 不回了：這一次停下來。
  s.fake.override = (path, b) => { if (path.endsWith('/profit_loss') && b.begin_date === '2025-08-01') { s.fake.hang.add(path); s.fake.drop(); } return undefined; };
  await s.tick();
  assert.equal((await s.status()).last?.reason, 'ok');
  const first = (await s.status()).accounts[0]!;
  assert.deepEqual([first.realized?.from, first.backfill, (await s.status()).backfillError], ['2025-09-01', 'more', 'timeout']);
  s.fake.override = undefined;
  s.fake.hang.clear();
  await s.restart();
  const from = s.fake.requests.length;
  await s.tick();
  assert.equal(s.asked(from).length, 0, '剛失敗，等 20 分鐘');
  s.clock.now += 21 * 60_000;
  await s.tick();
  const asked = s.asked(from);
  assert.deepEqual([asked[0]!.what, asked[0]!.begin_date, asked[0]!.end_date], ['profit_loss', '2025-08-01', '2025-08-31']);
  assert.ok(asked.every((a) => !String(a.what).startsWith('position') && a.what !== 'account_balance'), '每天的已經有了，不重查');
  const done = (await s.status()).accounts[0]!;
  assert.deepEqual([done.realized?.from, done.backfill], ['2022-12-01', 'done']);
  const dump = () => s.query('SELECT * FROM realized ORDER BY 1').concat(s.query('SELECT * FROM trade ORDER BY 1'), s.query('SELECT * FROM closed_lot ORDER BY 1, 2'));
  const before = dump();
  assert.equal(before.length, 4 + 4 + s.query('SELECT 1 FROM trade').length);
  const next = s.fake.requests.length;
  s.clock.now = at('2026-12-29T20:30');
  await s.tick();
  assert.deepEqual(dump(), before);
  assert.deepEqual(s.asked(next).map((a) => a.what).filter((w) => w.startsWith('profit')), ['profit_loss'], '只重查最近 10 個交易日的清單，齊的明細不查');
  assert.equal(s.query("SELECT COUNT(*) FROM fetch WHERE query = 'realized' AND purpose = 'backfill' AND day_from = '2025-08-01'")[0], '1');
});

test('AC-2-3 給了別筆的明細：整輪作廢重來，不存；一直一樣地對不上就照存、列成對不上', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  let times = 0;
  // 第一輪的第一筆明細給成第二檔的。
  s.fake.override = (path, b) => (path.endsWith('/position_detail') && b.detail_id === 0 && ++times === 1 ? [{ date: '2026-11-03', code: '8802', quantity: 300, price: 123.5, dseq: 'X', direction: 'Buy', cond: 'Cash' }] : undefined);
  await s.tick();
  assert.equal(times, 3, '第 2 輪換第 4 檔對不上（沒有明細）、和第 1 輪不一樣，第 3 輪還是一樣才照存');
  assert.deepEqual(s.query("SELECT COUNT(*) FROM fetch WHERE query = 'positions'"), ['1'], '作廢的那幾輪沒有存');
  assert.deepEqual(s.query("SELECT symbol, quantity FROM v_open_lot WHERE symbol = '8801' ORDER BY quantity"), ['8801 26000', '8801 31000']);
  assert.deepEqual(s.query("SELECT what, symbol, reason FROM v_check_item WHERE what = 'position_lots'"), ['position_lots 8803 quantity']);
  assert.deepEqual((await s.status()).accounts[0]!.kinds.find((k) => k.kind === 'positions'), { kind: 'positions', days: 1, last: '2026-12-28' }, '查到了、只是對不上：不再一直重試');
});

test('AC-2-3 清單逾時、途中 shioaji 結束：這一次停下來，重新登入後從清單重查，明細不會掛錯', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  s.fake.hang.add('/api/v1/portfolio/position_unit');
  await s.tick();
  let status = await s.status();
  assert.equal(status.last?.reason, 'timeout');
  assert.deepEqual(status.accounts[0]!.kinds.map((k) => `${k.kind} ${k.days}`), ['balance 1', 'settlements 1', 'positions 0'], '補不回來的先查，已經存好了');
  assert.equal(status.next, at('2026-12-28T20:35'));
  s.fake.hang.clear();
  s.fake.override = (path, b) => { if (path.endsWith('/position_detail') && b.detail_id === 1) { for (const c of s.children) c.kill('SIGKILL'); s.fake.hang.add(path); } return undefined; };
  s.clock.now = at('2026-12-28T20:35');
  await s.tick();
  status = await s.status();
  assert.ok(['ended', 'timeout'].includes(status.last!.reason), status.last!.reason);
  assert.equal(s.query("SELECT COUNT(*) FROM fetch WHERE query = 'positions'")[0], '0', '查到一半的那一輪不存');
  s.fake.override = undefined;
  s.fake.hang.clear();
  const from = s.fake.requests.length;
  s.clock.now = at('2026-12-28T20:45');
  await s.tick();
  assert.equal((await s.status()).last?.reason, 'ok');
  assert.deepEqual(s.asked(from).slice(0, 2).map((a) => a.what), ['position_unit', 'position_detail'], '餘額與交割款不重查');
  assert.equal(s.query('SELECT COUNT(*) FROM open_lot')[0], '5');
});

test('AC-2-4 不擠掉看盤：連線快滿了就等、不算失敗；和探針共用一把鎖；行情被券商限流時才跟著停', async (t) => {
  let limited = false;
  const s = await collectKit(t, { marketLimited: () => limited });
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  s.links.count = () => 4;
  await s.tick();
  assert.deepEqual([s.children.length, (await s.status()).waiting], [0, 'connections']);
  s.links.count = () => 3;
  s.clock.now += 60_000;
  await s.tick();
  assert.equal(s.children.length, 0, '5 分鐘後才再看');
  s.clock.now += 5 * 60_000;
  s.gate.holder = 'probe';
  await s.tick();
  assert.deepEqual([s.children.length, (await s.status()).waiting], [0, 'probe']);
  delete s.gate.holder;
  limited = true;
  s.clock.now += 2 * 60_000;
  await s.tick();
  assert.deepEqual([s.children.length, (await s.status()).waiting], [0, 'marketLimited']);
  limited = false;
  // 問不到連線數的時候照跑（回報的數字本來就可能少算）。
  s.links.count = () => undefined;
  s.clock.now += 6 * 60_000;
  await s.tick();
  const status = await s.status();
  assert.deepEqual([s.children.length, status.waiting, status.last?.reason], [1, undefined, 'ok']);
  assert.equal(s.gate.holder, undefined, '跑完放開');
});

test('AC-2-4 帳務被限流（429）：今天不再查，過了午夜才補', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  s.fake.fail.set('/api/v1/portfolio/position_unit', { status: 429, times: 1 });
  await s.tick();
  const status = await s.status();
  assert.deepEqual([status.last?.reason, status.limited], ['limited', true]);
  await s.until('2026-12-29T00:00');
  assert.equal(s.children.length, 1);
  await s.tick();
  assert.equal(s.children.length, 2);
  assert.deepEqual(s.query(LATE), ['2026-12-28 1']);
});

test('AC-2-5 log、狀態、留下的檔裡沒有帳號、姓名、代號、金額、股數；資料庫裡沒有真的帳號與姓名', async (t) => {
  const s = await collectKit(t);
  await s.on();
  // 有查成功的，也有失敗的（回應的錯誤訊息裡帶著帳號與金額）。
  s.fake.fail.set('/api/v1/portfolio/settlements', { status: 500, times: 2 });
  await s.tick();
  s.clock.now = at('2026-12-28T20:36');
  await s.tick();
  const status = await s.status();
  const text = [s.logs.join('\n'), JSON.stringify(status), statusLines(status).join('\n'), s.files(s.shioajiDir)].join('\n');
  const names = [...s.fake.sent].filter((v) => v.length >= 3);
  assert.ok(names.includes('7654321') && names.includes(FAKE_PERSON.username) && names.includes('57000') && names.includes('8801'));
  // 日期與時間裡的數字不算。
  const plain = text.replace(/20\d\d-\d\d-\d\d(\/\w+)?/g, '').replace(/"(at|next|lastAt|nextAt)":\d+/g, '').replace(/\d\d:\d\d/g, '');
  assert.deepEqual(names.filter((v) => plain.includes(v)), []);
  assert.ok(!existsSync(`${s.shioajiDir}/logs`) && !existsSync(`${s.shioajiDir}/home`) && !existsSync(`${s.shioajiDir}/work`), '它的檔刪掉了');
  const stored = s.files(`${s.dataDir}/accounting`);
  for (const secret of ['7654321', '7650987', '7651234', FAKE_PERSON.person_id, FAKE_PERSON.username, s.fake.key, s.fake.secret]) assert.ok(!stored.includes(secret), '資料庫與設定裡沒有');
  assert.ok(s.query("SELECT json FROM raw_row WHERE json LIKE '%acc_balance%'")[0]!.includes('1234567'), '原始層本來就要有金額');
});

test('AC-2-5 回應裡的帳號換不乾淨：那一種整次不存，別種照存，狀態寫原因', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  s.fake.clean = false;
  await s.on();
  await s.tick();
  const status = await s.status();
  assert.equal(status.last?.reason, 'some');
  assert.deepEqual(status.accounts[0]!.kinds.map((k) => k.days), [0, 1, 1]);
  assert.equal(s.query("SELECT status, error FROM fetch WHERE query = 'balance'")[0], 'rejected identity');
  s.clock.now = at('2026-12-29T10:00');
  assert.deepEqual((await s.status()).accounts[0]!.missing, [{ day: '2026-12-28', kinds: [{ kind: 'balance', reason: 'identity' }] }]);
});

test('AC-2-6 刪除：要再確認一次；帳務的檔、設定、備份與 shioaji 的資料夾都沒了，對照也清掉；再打開從頭來', async (t) => {
  const s = await collectKit(t);
  await s.on();
  await s.tick();
  await assert.rejects(s.call('accounting-delete'), /再輸入一次/);
  s.gate.holder = 'probe';
  await assert.rejects(s.call('accounting-delete', { sure: true }), /accounting-probe 還在跑/);
  delete s.gate.holder;
  assert.ok(existsSync(s.dbFile));
  assert.deepEqual(await s.call('accounting-delete', { sure: true }), { removed: true });
  assert.deepEqual(readdirSync(s.dataDir), []);
  assert.ok(!s.vault.values().some((v) => v.includes('7654321')));
  const status = await s.status();
  assert.deepEqual([status.on, status.accounts, status.last], [false, [], undefined]);
  s.install();
  await s.on();
  await s.tick();
  assert.deepEqual((await s.status()).accounts.map((a) => a.alias), ['sinopac-F1', 'sinopac-H1', 'sinopac-S1']);
});

test('AC-2-7 券商改了欄位：原文照存（餘額隔天就沒了）、狀態寫是哪個欄位、整理層不採用看不懂的；改回來就不再列', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  s.fake.override = (path) => (path.endsWith('/account_balance') ? { balance_total: 1_234_567, date: '2026-12-28', errmsg: '' }
    : path.endsWith('/profit_loss') ? [{ id: 0, code: '8801', quantity: '五萬', price: 60, date: '2026-12-28', dseq: 'B8001', pnl: 5, pr_ratio: 0, pnl_pct: 0, cond: 'Cash', seqno: '' }] : undefined);
  await s.tick();
  let status = await s.status();
  assert.deepEqual(status.changes, [{ type: 'S', kind: 'balance', field: 'acc_balance', day: '2026-12-28' }, { type: 'S', kind: 'realized', field: 'quantity', day: '2026-12-28' }]);
  assert.ok(s.query("SELECT json FROM raw_row WHERE json LIKE '%balance_total%'")[0]!.includes('1234567'));
  assert.deepEqual(status.accounts[0]!.kinds.map((k) => k.days), [1, 1, 1]);
  assert.equal(s.query('SELECT COUNT(*) FROM realized')[0], '0');
  assert.match(statusLines(status).join('\n'), /證券的餘額：acc_balance（2026-12-28 起）/);
  s.fake.override = undefined;
  s.clock.now = at('2026-12-29T20:30');
  await s.tick();
  status = await s.status();
  assert.deepEqual(status.changes, []);
  assert.ok(Number(s.query('SELECT COUNT(*) FROM realized')[0]) > 0);
});

test('AC-2-8 資料庫搬到別台：開關是關的；打開了也不收集，確認代稱對到哪個帳戶之後才開始', async (t) => {
  const s = await collectKit(t);
  await s.on();
  await s.tick();
  // 換一台：設定與保管處的對照都沒有，只有資料庫。
  const { rmSync } = await import('node:fs');
  rmSync(s.stateFile);
  const { createMemoryVault } = await import('../src/vault/vault.ts');
  const vault = createMemoryVault();
  for (const name of s.vault.names().filter((n) => !n.includes('account-'))) await vault.set(name, s.vault.get(name)!);
  await s.restart({ vault: () => vault });
  assert.equal((await s.status()).on, false);
  s.clock.now = at('2026-12-29T20:30');
  await s.on();
  const before = s.children.length;
  await s.tick();
  assert.deepEqual([s.children.length, (await s.status()).confirm], [before, ['sinopac-F1', 'sinopac-H1', 'sinopac-S1']]);
  const confirm = (args: Record<string, unknown>) => s.call<import('../src/accounting/collector.ts').ConfirmStatus>('accounting-confirm', args);
  s.links.count = () => 4;
  let c = await confirm({ action: 'start' });
  while (c.running) { await new Promise((r) => setTimeout(r, 20)); c = await confirm({ action: 'status' }); }
  assert.deepEqual([c.error, c.choices, s.children.length], ['connections', [], before], '連線快滿了也不登入');
  s.links.count = () => 1;
  s.gate.holder = 'probe';
  await assert.rejects(confirm({ action: 'start' }), /正在用/);
  delete s.gate.holder;
  c = await confirm({ action: 'start' });
  while (c.running) { await new Promise((r) => setTimeout(r, 20)); c = await confirm({ action: 'status' }); }
  assert.deepEqual(c.choices, [{ n: 1, type: 'S', tail: '21' }, { n: 2, type: 'F', tail: '87' }, { n: 3, type: 'H', tail: '34' }]);
  await assert.rejects(confirm({ action: 'accept', choose: { 'sinopac-S1': 2, 'sinopac-F1': 1, 'sinopac-H1': 3 } }), /種類要一樣/);
  await assert.rejects(confirm({ action: 'accept', choose: { 'sinopac-S1': 1 } }), /選的帳戶不對/);
  assert.equal(vault.names().some((n) => n.includes('account-')), false, '選錯的一個都沒存');
  s.clock.now += 11 * 60_000;
  await assert.rejects(confirm({ action: 'accept', choose: { 'sinopac-S1': 1, 'sinopac-F1': 2, 'sinopac-H1': 3 } }), /過期/);
  c = await confirm({ action: 'start' });
  while (c.running) { await new Promise((r) => setTimeout(r, 20)); c = await confirm({ action: 'status' }); }
  // 這台沒有複委託的那個帳戶。
  s.fake.accounts = s.fake.accounts.filter((a) => a.account_type !== 'H');
  c = await confirm({ action: 'accept', choose: { 'sinopac-S1': 1, 'sinopac-F1': 2, 'sinopac-H1': 0 } });
  assert.deepEqual(c.mapped, [{ alias: 'sinopac-F1', type: 'F', tail: '87' }, { alias: 'sinopac-H1', type: 'H', tail: undefined }, { alias: 'sinopac-S1', type: 'S', tail: '21' }]);
  await s.idle();
  assert.deepEqual(s.query("SELECT DISTINCT account FROM fetch WHERE trading_day = '2026-12-29'"), ['sinopac-S1']);
  assert.ok(!s.logs.join('\n').includes('"21"'));
});

test('AC-2-8 換成別人的金鑰：登入後一個認得的帳戶都沒有，不收集，等確認', async (t) => {
  const s = await collectKit(t);
  await s.on();
  await s.tick();
  const rows = s.query('SELECT COUNT(*) FROM fetch')[0];
  s.fake.accounts = [{ account_type: 'S', broker_id: '9X9Z', account_id: '7659999', signed: true, ...FAKE_PERSON }];
  s.clock.now = at('2026-12-29T20:30');
  await s.tick();
  const status = await s.status();
  assert.deepEqual([status.last?.reason, status.other], ['otherAccounts', true]);
  assert.equal(s.query('SELECT COUNT(*) FROM fetch')[0], rows);
  const before = s.children.length;
  await s.until('2026-12-29T23:00');
  assert.equal(s.children.length, before, '不會一直登入');
});

test('AC-2-9 晚上才恢復：馬上補查全部；停超過 10 個交易日：已實現從最後一個查過的日子接起，沒有洞', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  s.clock.now = at('2026-10-08T20:30');
  await s.tick();
  // 停到 12-28 晚上 22:10。
  await s.restart();
  s.clock.now = at('2026-12-28T22:10');
  const from = s.fake.requests.length;
  await s.tick();
  const asked = s.asked(from);
  assert.deepEqual(asked.filter((a) => a.what === 'profit_loss').map((a) => `${a.begin_date}~${a.end_date}`), ['2026-10-09~2026-10-31', '2026-11-01~2026-11-30', '2026-12-01~2026-12-28']);
  assert.deepEqual(s.query("SELECT COUNT(*), MIN(day), MAX(day) FROM covered_day WHERE what = 'realized' AND state = 'ok' AND day > '2026-10-08'"), ['81 2026-10-09 2026-12-28']);
  assert.deepEqual(s.query(DATED).at(-1), '2026-12-28 balance positions settlements');
  const stock = (await s.status()).accounts[0]!;
  assert.deepEqual([stock.missingDays > 40, stock.missing.length, stock.missing[0]!.day], [true, 20, '2026-12-24']);
});

test('AC-2-9 查詢失敗：當晚隔 5、10、20、40、60 分鐘再試，隔天早上再試；只補缺的那一種，狀態寫哪一種、為什麼', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  s.fake.fail.set('/api/v1/portfolio/settlements', { status: 500 });
  s.fake.fail.set('/api/v1/portfolio/position_unit', { status: 503 });
  const runs: string[] = [];
  const watch = async (to: string) => { for (; s.clock.now < at(to); s.clock.now += 60_000) { const n = s.children.length; await s.tick(); if (s.children.length > n) runs.push(new Date(s.clock.now + 8 * 3_600_000).toISOString().slice(11, 16)); } };
  await watch('2026-12-28T21:00');
  assert.deepEqual((await s.status()).accounts[0]!.missing, [], '還在補的不算缺');
  await watch('2026-12-29T00:00');
  assert.deepEqual(runs, ['20:30', '20:35', '20:45', '21:05', '21:45', '22:45']);
  assert.deepEqual(s.query("SELECT COUNT(*) FROM fetch WHERE query = 'balance'"), ['1'], '查到的不重查');
  await watch('2026-12-29T08:00');
  assert.deepEqual(runs.slice(6), ['00:00', '07:00', '07:30']);
  s.fake.fail.clear();
  await watch('2026-12-29T10:00');
  assert.equal(runs.length, 9, '次數用完了');
  const [account] = (await s.status()).accounts;
  assert.deepEqual(account!.missing, [{ day: '2026-12-28', kinds: [{ kind: 'settlements', reason: 'http-500' }, { kind: 'positions', reason: 'http-503' }] }]);
  assert.match(statusLines(await s.status()).join('\n'), /交割款（券商回 HTTP 500）、庫存（券商回 HTTP 503）/);
});

test('可疑的：已實現變少、庫存變空，10 分鐘後用同樣的條件再查一次才採用，不佔失敗的次數', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  await s.tick();
  assert.equal(s.query("SELECT COUNT(*) FROM realized WHERE close_day = '2026-12-28'")[0], '1');
  const { closed } = s.fake;
  s.fake.closed = closed.slice(1);
  s.clock.now = at('2026-12-29T20:30');
  await s.tick();
  let [account] = (await s.status()).accounts;
  assert.equal(account!.suspicious, 1);
  assert.equal(s.query("SELECT COUNT(*) FROM realized WHERE close_day = '2026-12-28'")[0], '1', '先不採用');
  const from = s.fake.requests.length;
  s.clock.now = at('2026-12-29T20:39');
  await s.tick();
  assert.equal(s.asked(from).length, 0);
  s.clock.now = at('2026-12-29T20:41');
  await s.tick();
  assert.deepEqual(s.asked(from).filter((a) => a.what !== 'profit_loss_detail').map((a) => [a.what, a.begin_date, a.end_date]), [['profit_loss', '2026-12-15', '2026-12-29']]);
  [account] = (await s.status()).accounts;
  assert.equal(account!.suspicious, 0);
  assert.equal(s.query("SELECT COUNT(*) FROM realized WHERE close_day = '2026-12-28'")[0], '0', '兩次一樣才採用');
  // 庫存突然變空、已實現看不到對應的平倉：查兩次還是不採用，不會一直登入。
  s.fake.soldOut = true;
  s.clock.now = at('2026-12-30T20:30');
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
  s.clock.now = at('2026-12-29T20:30');
  await s.tick();
  assert.equal(s.query("SELECT COUNT(*) FROM fetch WHERE purpose = 'backfill'")[0], '0');
  assert.equal(s.query(DATED).length, 2);
  s.clock.now = at('2026-12-30T12:00');
  await s.call('accounting-backfill');
  s.clock.now = at('2026-12-30T20:30');
  await s.tick();
  status = await s.status();
  assert.deepEqual([status.hold, status.accounts[0]!.backfill], [false, 'done']);
});

test('往回補：券商一直拒絕更早的，三個晚上之後就當成不給了；明細沒查到的之後補', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  s.fake.override = (path, b) => { if (path.endsWith('/profit_loss')) { if (String(b.begin_date) < '2026-10-01') throw 400; } return undefined; };
  s.fake.fail.set('/api/v1/portfolio/profit_loss_detail', { status: 500, times: 1 });
  for (const day of ['2026-12-28', '2026-12-29', '2026-12-30']) { s.clock.now = at(`${day}T20:30`); await s.until(`${day}T23:30`, 10); }
  const [account] = (await s.status()).accounts;
  assert.deepEqual([account!.realized?.from, account!.backfill, account!.missingLots], ['2026-10-01', 'limit', 0]);
  const count = s.children.length;
  s.clock.now = at('2026-12-31T20:30');
  await s.until('2026-12-31T23:30', 10);
  assert.equal(s.children.length, count + 1, '之後只有每天的那一次');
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
  s.clock.now = at('2026-12-28T20:31');
  await s.call('accounting-auto', { on: true });
  await s.idle();
  assert.deepEqual([s.children.length, (await s.status()).last?.reason], [2, 'ok']);
  const empty = await collectKit(t);
  await empty.vault.set('sinopac-accounting.api-key', '-'); // leak-ok: 保管處裡的名稱，不是金鑰
  await empty.restart({ vault: () => ({ names: () => [], get: () => undefined, set: async () => {} }) });
  await assert.rejects(empty.call('accounting-auto', { on: true }), /沒有帳務的金鑰/);
});

test('AC-2-4 重算與寫入在另一個執行緒：等它的時候伺服器照樣做別的事', async (t) => {
  const s = await collectKit(t);
  const { openAccountingDb } = await import('../src/accounting/db.ts');
  mkdirSync(`${s.dataDir}/accounting`);
  const db = await openAccountingDb(s.dbFile, () => {});
  let turns = 0;
  const count = () => { turns++; timer = setImmediate(count); };
  let timer = setImmediate(count);
  await db.call('rebuild', undefined);
  clearImmediate(timer);
  // 這裡就關：Windows 上檔案開著，測試台刪不掉資料夾。
  await db.close();
  assert.ok(turns > 0, '同步做的話，做完之前一輪都轉不到');
});

test('查到的時候已經不是那一天的：過了 15:00 才回來的期貨庫存、過了午夜才回來的餘額都不存，記成太晚', async (t) => {
  const s = await collectKit(t);
  s.clock.now = at('2026-12-24T20:30');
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
  s.clock.now = at('2026-12-29T20:30');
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
  s.clock.now = at('2026-12-29T20:30');
  await s.tick();
  assert.equal((await s.status()).accounts[0]!.missingLots, 0);
  assert.deepEqual(s.asked(Math.min(from, again)).filter((a) => a.what === 'profit_loss_detail').map((a) => a.detail_id), [0, 1], '兩筆分不出誰是誰，一起查');
});

test('餘額帶著錯誤訊息的不算查到；停了三個月、第一段就查不到的，後面的不查：不留洞', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  s.clock.now = at('2026-09-30T20:30');
  s.fake.override = (path) => (path.endsWith('/account_balance') ? { acc_balance: 0, date: '', errmsg: 'account 7654321 not ready' } : undefined);
  await s.tick();
  const [account] = (await s.status()).accounts;
  assert.deepEqual([account!.kinds[0]!.days, account!.realized!.through], [0, '2026-09-30']);
  assert.ok(!s.logs.join('').includes('not ready') && !s.files(`${s.dataDir}/accounting`).includes('not ready'));
  s.clock.now = at('2026-12-28T20:30');
  s.fake.override = (path, b) => { if (path.endsWith('/profit_loss') && b.begin_date === '2026-10-01') throw 500; return undefined; };
  const from = s.fake.requests.length;
  await s.tick();
  assert.deepEqual(s.asked(from).filter((a) => a.what === 'profit_loss' && String(a.begin_date) >= '2026-10-01').map((a) => a.begin_date), ['2026-10-01']);
  assert.equal((await s.status()).accounts[0]!.realized!.through, '2026-09-30');
});

test('每次查詢隔半秒以上', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  await s.tick();
  // 最後一次是登出之後等連線退回去。第一次查詢不用等。
  assert.equal(s.sleeps.length, s.asked().length - 1 + 1);
  assert.ok(s.sleeps.slice(0, -1).every((ms) => ms > 0 && ms <= 550));
});

/** 另一個人的證券帳戶。 */
const OTHER = { account_type: 'S', broker_id: '9X9Z', account_id: '7659999', signed: true, ...FAKE_PERSON };

test('AC-2-8 這台有自己的對照，資料庫檔卻換成別台的：全部重新確認；確認之後是同一份就不再問', async (t) => {
  const { copyFileSync } = await import('node:fs');
  const [mine, theirs] = [await collectKit(t), await collectKit(t)];
  for (const s of [mine, theirs]) s.fake.accounts = [s.fake.accounts[0]!];
  theirs.fake.accounts = [OTHER];
  for (const s of [mine, theirs]) { await s.on(); await s.tick(); }
  assert.deepEqual((await mine.status()).confirm, []);
  await mine.restart();
  copyFileSync(theirs.dbFile, mine.dbFile);
  mine.clock.now = at('2026-12-29T20:30');
  const before = mine.children.length;
  await mine.tick();
  assert.deepEqual([mine.children.length, (await mine.status()).confirm], [before, ['sinopac-S1']]);
  const confirm = (args: Record<string, unknown>) => mine.call<import('../src/accounting/collector.ts').ConfirmStatus>('accounting-confirm', args);
  let c = await confirm({ action: 'start' });
  while (c.running) { await new Promise((r) => setTimeout(r, 20)); c = await confirm({ action: 'status' }); }
  await confirm({ action: 'accept', choose: { 'sinopac-S1': 0 } });
  await mine.idle();
  assert.deepEqual(mine.query("SELECT DISTINCT account FROM fetch WHERE trading_day = '2026-12-29'"), ['sinopac-S2'], '別人的 S1 沒有混進來，自己的另外給代稱');
  assert.deepEqual((await mine.status()).confirm, []);
});

test('AC-2-8 刪掉之後又把舊的資料庫放回來：要確認，不會另外開一個代稱；在看過之後、登入以前被換掉的也擋得住', async (t) => {
  const { copyFileSync } = await import('node:fs');
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  await s.tick();
  const saved = `${s.dataDir}/saved.sqlite`;
  copyFileSync(s.dbFile, saved);
  await s.call('accounting-delete', { sure: true });
  s.install();
  await s.on();
  s.clock.now = at('2026-12-29T10:00');
  assert.deepEqual((await s.status()).confirm, []);
  // 狀態已經看過「沒有資料庫」了，才放回來。
  mkdirSync(`${s.dataDir}/accounting`, { recursive: true });
  copyFileSync(saved, s.dbFile);
  s.clock.now = at('2026-12-29T20:30');
  const before = s.children.length;
  await s.tick();
  assert.deepEqual([s.children.length, (await s.status()).confirm], [before, ['sinopac-S1']]);
});

test('狀態不說「沒有缺」：晚上才開的期貨帳戶、整晚查不到的複委託、一直沒輪到的帳戶', async (t) => {
  const s = await collectKit(t);
  await s.on();
  s.fake.override = (path, b) => { if (path.endsWith('/account_balance') && b.account_type === 'H') throw 500; return undefined; };
  for (const day of ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24']) { s.clock.now = at(`${day}T20:30`); await s.tick(); }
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
    s.clock.now = at(`${day}T20:30`);
    refuse = month;
    await s.tick();
    // 同一晚再試就補得過去，但只補到下一個要拒絕的月份以前。
    s.clock.now = at(`${day}T20:51`);
    refuse = day === '2026-12-21' ? '2026-05-01' : day === '2026-12-22' ? '2026-02-01' : '';
    await s.tick();
  }
  assert.equal((await s.status()).accounts[0]!.backfill, 'done');
});

test('伺服器剛開、問不到看盤那支有幾條連線：先等，不登入；五分鐘還問不到才照跑', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  s.clock.now = at('2026-12-28T20:40');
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
  s.clock.now = at('2026-12-29T20:30');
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
  s.clock.now = at('2026-12-29T20:30');
  await s.tick();
  assert.deepEqual(s.query("SELECT i.symbol, r.lots_complete FROM realized r JOIN instrument i ON i.instrument = r.instrument WHERE close_day = '2026-12-29' ORDER BY 1"), ['8811 1', '8812 0', '8813 0']);
  s.clock.now = at('2026-12-30T20:30');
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
  assert.equal(s.children.length - before, 3, '14:45、20:30、隔天早上各一次');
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
  s.clock.now = at('2026-12-29T20:30');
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
  s.clock.now = at('2026-12-29T20:30');
  for (let i = 0; i < 20; i++) { await s.tick(); s.clock.now += 30_000; }
  assert.equal(logged(), 2, '10 分鐘裡兩次');
});

test('餘額上寫的日期不是那一天、交割款是空的：照存，狀態講出來', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  s.fake.today = () => '2026-12-24 20:30:01';
  s.fake.override = (path) => (path.endsWith('/settlements') ? [] : undefined);
  await s.tick();
  const status = await s.status();
  assert.deepEqual(status.changes.map((c) => [c.kind, c.why]), [['balance', 'day'], ['settlements', 'empty']]);
  assert.match(statusLines(status).join('\n'), /證券的餘額：上面的日期不是那一天/);
  assert.deepEqual(status.accounts[0]!.kinds.map((k) => k.days), [1, 1, 1]);
});

test('AC-2-8 換了資料庫、確認之後：一個帳戶只有一個代稱，原本的對照不留著', async (t) => {
  const { copyFileSync } = await import('node:fs');
  const [mine, theirs] = [await collectKit(t), await collectKit(t)];
  mine.fake.accounts = [mine.fake.accounts[0]!, OTHER];
  theirs.fake.accounts = [OTHER];
  for (const s of [mine, theirs]) { await s.on(); await s.tick(); }
  await mine.restart();
  copyFileSync(theirs.dbFile, mine.dbFile);
  mine.clock.now = at('2026-12-29T20:30');
  const confirm = (args: Record<string, unknown>) => mine.call<import('../src/accounting/collector.ts').ConfirmStatus>('accounting-confirm', args);
  let c = await confirm({ action: 'start' });
  while (c.running) { await new Promise((r) => setTimeout(r, 20)); c = await confirm({ action: 'status' }); }
  await confirm({ action: 'accept', choose: { 'sinopac-S1': 2 } });
  await mine.idle();
  assert.deepEqual(['s1', 's2'].map((n) => mine.vault.get(`sinopac-accounting.account-${n}`)), ['9X9Z|7659999', '9X9Z|7654321']);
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
