// 按「更新」（src/accounting/collector.ts 的 HoldingsSource；docs/tasks/accounting.md 第 3 段 AC-3-7、3-8）：假時鐘、假的帳務 shioaji（虛構帳務）、真的資料庫與子程序。
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { statusLines } from '../src/accounting/collect-report.ts';
import { FILE_KEY } from '../src/accounting/file-key.ts';
import { alive, at, collectKit } from './support/collect-kit.ts';

const POSITIONS = '/api/v1/portfolio/position_unit';
type Kit = Awaited<ReturnType<typeof collectKit>>;
const view = (s: Kit) => s.holdings().view()!;
const quantities = (s: Kit) => view(s).accounts.map((a) => a.holdings.map((h) => `${h.symbol} ${h.kind} ${h.quantity}`));
/** 按下去，等它跑完。 */
async function press(s: Kit) {
  s.holdings().refresh();
  await s.idle();
  return view(s).refresh.last?.reason ?? (view(s).refresh.last?.ok ? 'ok' : undefined);
}
/** 收集記的成功、失敗與卡住的；「更新」都不能動到。 */
const collected = async (s: Kit) => { const { last, accounts, changes, limited, droppedOut } = await s.status(); return JSON.stringify([last?.reason, accounts.map((a) => [a.kinds, a.missing, a.failing]), changes, limited, droppedOut]); };
const manual = (s: Kit) => s.query("SELECT COUNT(*) FROM fetch WHERE purpose = 'manual' AND status = 'ok'")[0];

test('AC-3-8 每天的收集沒打開也能按：只登入一次、只查證券帳戶的庫存清單；兩台同時按只查一次；60 秒內不能再按', async (t) => {
  const s = await collectKit(t);
  s.clock.now = at('2026-12-28T10:00');
  assert.deepEqual([view(s).accounts, view(s).collecting, view(s).refresh], [[], false, { state: 'idle', last: null, blocked: null }]);
  s.holdings().refresh();
  s.holdings().refresh();
  assert.equal(view(s).refresh.state, 'running');
  await s.idle();
  assert.deepEqual([s.children.filter(alive).length, existsSync(s.shioajiDir) ? readdirSync(s.shioajiDir) : []], [0, ['bin', 'shioaji-state.json']], '查完就關掉、清掉暫存');
  assert.deepEqual([s.children.length, s.asked().map((a) => [a.what, a.account_type])], [1, [['position_unit', 'S']]]);
  assert.deepEqual(quantities(s), [['8801 cash 57000', '8802 cash 321', '8802 margin 43000', '8803 short 38000']]);
  assert.deepEqual([view(s).refresh.last, view(s).accounts[0]!.at], [{ at: s.clock.now * 1000, ok: true }, s.clock.now * 1000]);
  assert.deepEqual(view(s).refresh.blocked, { reason: 'recent', until: (s.clock.now + 60_000) * 1000 });
  await press(s);
  assert.equal(s.children.length, 1);
  s.clock.now += 60_000;
  assert.equal(await press(s), 'ok');
  assert.equal(s.children.length, 2);
  assert.deepEqual(s.query('SELECT COUNT(*) FROM covered_day'), ['0'], '不當成那一天的庫存');
  // 重開之後馬上看得到，不用先打開收集
  await s.restart();
  await s.tick();
  assert.equal(quantities(s)[0]!.length, 4);
  assert.equal(s.logs.filter((l) => /880\d|57000/.test(l)).length, 0);
});

test('按「更新」也記停頓多久、停在哪一步；重開之後狀態還看得到，不動到收集自己的', async (t) => {
  const s = await collectKit(t);
  s.clock.now = at('2026-12-28T10:00');
  const block = (ms: number) => { for (const until = performance.now() + ms; performance.now() < until;); };
  const platform = s.options.session!.platform!;
  s.options.session!.platform = { ...platform, kill: (pid) => { block(300); process.kill(pid, 'SIGKILL'); } };
  s.fake.override = (path) => { if (path.endsWith('/position_unit')) block(300); return undefined; };
  s.onSpawn = () => block(1_500);
  assert.equal((await s.status()).pressed, undefined);
  assert.equal(await press(s), 'ok');
  await s.restart();
  const status = await s.status();
  const { pauses, ...rest } = status.pressed!;
  assert.deepEqual([{ ...rest, seconds: 0 }, pauses.long.spawn, pauses.long.query! >= 1, pauses.long.close! >= 1, status.last], [{ at: s.clock.now, seconds: 0, marketDrops: 0 }, 1, true, true, undefined]);
  assert.ok(pauses.max >= 1_400, String(pauses.max));
  // 慢的機器上準備資料夾可能更久：那時最久的就不是開程式。
  if (pauses.max < 1_700) assert.equal(pauses.at, 'spawn');
  assert.match(statusLines(status).join('\n'), /還沒跑過\n上次按「更新」而登入：2026-12-28 10:00｜到登出 \d+ 秒｜看盤斷線 0 次\n {2}伺服器最久停頓 \d+ 毫秒（.+?時）/);
});

test('AC-3-8 連線快滿、問不到幾條、看盤沒連上、沒金鑰、被限流：不登入，直接說原因', async (t) => {
  const s = await collectKit(t);
  s.clock.now = at('2026-12-28T10:00');
  for (const count of [4, undefined]) {
    s.links.count = () => count;
    assert.equal(await press(s), 'connections');
    s.clock.now += 60_000;
  }
  s.links.connected = false;
  assert.deepEqual(view(s).refresh.blocked, { reason: 'market' });
  await press(s);
  s.links.connected = true;
  s.gate.holder = 'probe';
  assert.deepEqual(view(s).refresh.blocked, { reason: 'busy' });
  s.gate.holder = undefined;
  await s.restart({ marketLimited: () => true });
  assert.deepEqual(view(s).refresh.blocked, { reason: 'limited' });
  await s.restart({ supported: false });
  assert.deepEqual(view(s).refresh.blocked, { reason: 'unsupported' });
  assert.equal(s.children.length, 0);
});

test('AC-3-8 查到空的（連按幾次、第一次就空的）、查失敗：上一次的數字與時間不變', async (t) => {
  const s = await collectKit(t);
  s.clock.now = at('2026-12-28T10:00');
  s.fake.soldOut = true;
  assert.equal(await press(s), 'ok');
  assert.deepEqual([view(s).accounts[0]!.at, view(s).accounts[0]!.emptyAt], [undefined, s.clock.now * 1000], '第一次就空的');
  s.fake.soldOut = false;
  s.clock.now += 60_000;
  const good = s.clock.now * 1000;
  await press(s);
  s.fake.soldOut = true;
  for (let i = 0; i < 2; i++) { s.clock.now += 60_000; assert.equal(await press(s), 'ok'); }
  assert.deepEqual([view(s).accounts[0]!.at, view(s).accounts[0]!.emptyAt, quantities(s)[0]!.length], [good, s.clock.now * 1000, 4]);
  s.fake.fail.set(POSITIONS, { status: 500 });
  s.clock.now += 60_000;
  assert.equal(await press(s), 'failed');
  assert.deepEqual([view(s).accounts[0]!.at, quantities(s)[0]!.length], [good, 4]);
});

test('AC-3-8 更新弄斷看盤：馬上停，15 分鐘內更新與收集都不登入，同一天兩次就不能再按；收集自己的次數不變', async (t) => {
  const s = await collectKit(t);
  await s.on();
  s.clock.now = at('2026-12-28T19:50');
  s.onSpawn = () => { s.links.drops++; };
  assert.equal(await press(s), 'dropped');
  assert.equal(s.asked().length, 0);
  assert.deepEqual(view(s).refresh.blocked, { reason: 'dropped', until: at('2026-12-28T20:05') * 1000 });
  s.onSpawn = undefined;
  s.clock.now = at('2026-12-28T20:00');
  await s.tick();
  assert.equal(s.children.length, 1, '收集也等');
  assert.equal((await s.status()).droppedOut, false);
  s.clock.now = at('2026-12-28T20:05');
  s.onSpawn = () => { s.links.drops++; };
  assert.equal(await press(s), 'dropped');
  s.onSpawn = undefined;
  s.clock.now += 16 * 60_000;
  assert.deepEqual(view(s).refresh.blocked, { reason: 'dropped' }, '今天不能再按');
  await s.tick();
  assert.deepEqual([s.children.length, (await s.status()).last?.reason], [3, 'ok'], '收集照樣試');
  // 收集弄斷的，更新也要等
  const other = await collectKit(t);
  await other.on();
  other.onSpawn = () => { other.links.drops++; };
  await other.tick();
  assert.deepEqual(view(other).refresh.blocked, { reason: 'dropped', until: (other.clock.now + 15 * 60_000) * 1000 });
});

test('AC-3-8 更新被限流：當天不能再按，20:00 的收集照樣會試', async (t) => {
  const s = await collectKit(t);
  await s.on();
  s.clock.now = at('2026-12-28T13:00');
  s.fake.fail.set(POSITIONS, { status: 429, times: 1 });
  assert.equal(await press(s), 'limited');
  s.clock.now = at('2026-12-28T19:00');
  assert.deepEqual(view(s).refresh.blocked, { reason: 'limited' });
  assert.equal((await s.status()).limited, false);
  assert.equal(saved(s).refresh?.limited, true, '馬上存：重開之後也不能再按');
  s.clock.now = at('2026-12-28T20:00');
  await s.tick();
  assert.equal((await s.status()).last?.reason, 'ok');
  s.clock.now = at('2026-12-29T09:30');
  assert.equal(view(s).refresh.blocked, null, '隔天就可以');
});

test('一天最多 20 次；重開伺服器不會重新數', async (t) => {
  const s = await collectKit(t);
  s.clock.now = at('2026-12-28T10:00');
  assert.equal(await press(s), 'ok');
  const state = JSON.parse(readFileSync(s.stateFile, 'utf8')) as { refresh: { n: number } };
  assert.equal(state.refresh.n, 1);
  state.refresh.n = 20;
  writeFileSync(s.stateFile, JSON.stringify(state));
  await s.restart();
  s.clock.now += 120_000;
  assert.deepEqual(view(s).refresh.blocked, { reason: 'daily' });
});

/** 收集正在查某一種時按「更新」。 */
function pressDuring(s: Kit, when: (path: string, body: Record<string, unknown>) => boolean, then: () => void = () => {}) {
  let done = false;
  s.fake.override = (path, body) => {
    if (!done && when(path, body)) { done = true; s.clock.now += 1_000; s.holdings().refresh(); assert.equal(view(s).refresh.state, 'queued'); then(); }
    return undefined;
  };
}

test('AC-3-8 收集正在跑：不開第二支，下一份清單以前先查庫存；收集記的、最後存到的和沒按過一樣', async (t) => {
  const plain = await collectKit(t);
  await plain.on();
  await plain.tick();
  const s = await collectKit(t);
  await s.on();
  pressDuring(s, (path) => path.endsWith('/account_balance'));
  await s.tick();
  assert.equal(s.children.length, 1);
  assert.deepEqual([view(s).refresh.state, view(s).refresh.last?.ok, manual(s)], ['idle', true, '1']);
  assert.equal(s.asked()[1]!.what, 'position_unit', '餘額查完就插進來');
  assert.equal(await collected(s), await collected(plain));
  const DAYS = 'SELECT account, what, day, state FROM covered_day ORDER BY 1, 2, 3';
  assert.deepEqual(s.query(DAYS), plain.query(DAYS));
});

test('AC-3-8 插在收集裡逾時、被限流：這次收集提早結束、不算它失敗，晚點補齊', async (t) => {
  for (const kind of ['timeout', 'limited'] as const) {
    const s = await collectKit(t);
    await s.on();
    pressDuring(s, (path) => path.endsWith('/account_balance'), () => {
      if (kind === 'limited') s.fake.fail.set(POSITIONS, { status: 429, times: 1 });
      else { let once = false; s.fake.stuck = (path) => path === POSITIONS && !once && (once = true); }
    });
    await s.tick();
    assert.equal(view(s).refresh.last?.reason, kind);
    const status = await s.status();
    assert.deepEqual([status.last?.reason, status.limited, status.accounts.find((a) => a.type === 'S')!.failing], ['refresh', false, []]);
    s.fake.override = undefined;
    s.fake.stuck = undefined;
    s.clock.now += 6 * 60_000;
    await s.tick();
    assert.equal((await s.status()).last?.reason, 'ok', kind);
    assert.deepEqual(s.query("SELECT DISTINCT query FROM fetch WHERE account = 'sinopac-S1' AND trading_day IS NOT NULL AND status = 'ok' ORDER BY 1"), ['balance', 'positions', 'settlements']);
  }
});

test('AC-3-8 排隊可以取消；等 2 分鐘還沒輪到就算沒查成', async (t) => {
  const s = await collectKit(t);
  await s.on();
  pressDuring(s, (path) => path.endsWith('/account_balance'), () => { s.holdings().cancel(); });
  await s.tick();
  assert.deepEqual([view(s).refresh.state, view(s).refresh.last, manual(s)], ['idle', null, '0']);
  const late = await collectKit(t);
  await late.on();
  pressDuring(late, (path) => path.endsWith('/account_balance'), () => { late.clock.now += 2 * 60_000; });
  await late.tick();
  assert.deepEqual([view(late).refresh.last?.reason, manual(late)], ['busy', '0']);
});

test('AC-3-7 帳務刪掉、代稱要先確認、標成「這台沒有這個帳戶」的：馬上清掉、不送', async (t) => {
  const s = await collectKit(t);
  s.clock.now = at('2026-12-28T10:00');
  await press(s);
  let changes = 0;
  s.holdings().onChange(() => { changes++; });
  const database = s.vault.get('sinopac-accounting.database')!;
  await s.vault.set('sinopac-accounting.database', 'another');
  assert.deepEqual([view(s).accounts, view(s).notCovered, view(s).refresh.blocked], [[], [], { reason: 'confirm' }]);
  await s.vault.set('sinopac-accounting.database', database);
  assert.equal(view(s).accounts.length, 1);
  await s.vault.set('sinopac-accounting.account-s1', '-');
  assert.deepEqual(view(s).accounts, []);
  await s.vault.set('sinopac-accounting.account-s1', 'x|7654321');
  assert.equal(view(s).accounts.length, 1);
  await s.call('accounting-delete', { sure: true });
  assert.ok(changes > 0);
  assert.deepEqual([view(s).accounts, view(s).notCovered], [[], []]);
});

/** 設定檔裡記的。 */
const saved = (s: Kit) => JSON.parse(readFileSync(s.stateFile, 'utf8')) as { tried: Record<string, { n: number; reason: string }>; stalled: string[]; refresh?: { n: number; limited?: boolean } };

test('查詢中過了 60 秒再按：不會再排一次', async (t) => {
  const s = await collectKit(t);
  s.clock.now = at('2026-12-28T10:00');
  s.fake.override = (path) => { if (path === POSITIONS) { s.clock.now += 61_000; s.holdings().refresh(); assert.equal(view(s).refresh.state, 'running'); } return undefined; };
  assert.equal(await press(s), 'ok');
  await s.idle();
  assert.deepEqual([s.children.length, view(s).refresh.state, view(s).refresh.blocked], [1, 'idle', null], '第二次按的不算');
});

test('收集被限流的當天，也不能按「更新」；沒有金鑰、以前存過的照樣看得到', async (t) => {
  const s = await collectKit(t);
  await s.on();
  s.clock.now = at('2026-12-28T10:00');
  await press(s);
  s.clock.now = at('2026-12-28T20:00');
  s.fake.fail.set('/api/v1/portfolio/account_balance', { status: 429, times: 1 });
  await s.tick();
  assert.equal((await s.status()).limited, true);
  assert.deepEqual(view(s).refresh.blocked, { reason: 'limited' });
  await s.restart({ vault: () => ({ ...s.vault, get: (name: string) => (/key|secret/i.test(name) && !/file/.test(name) ? undefined : s.vault.get(name)) }) as never });
  await s.tick();
  assert.deepEqual([view(s).accounts.length, view(s).refresh.blocked], [1, { reason: 'noKey' }]);
});

test('重開之後馬上按、資料庫已經換了一份：先確認，不登入', async (t) => {
  const s = await collectKit(t);
  s.clock.now = at('2026-12-28T10:00');
  await press(s);
  await s.vault.set('sinopac-accounting.database', 'another');
  await s.restart();
  s.clock.now += 120_000;
  assert.equal(await press(s), 'confirm');
  assert.equal(s.children.length, 1);
  assert.equal((await s.status()).pressed!.at, at('2026-12-28T10:00'), '沒登入的不蓋掉上一次量到的');
});

test('設定存不進去：算沒查成，不會一直寫「查詢中」', async (t) => {
  const s = await collectKit(t);
  s.clock.now = at('2026-12-28T10:00');
  rmSync(s.stateFile, { force: true });
  mkdirSync(s.stateFile, { recursive: true });
  assert.equal(await press(s), 'failed');
  assert.equal(view(s).refresh.state, 'idle');
});

test('回應裡的帳號換不乾淨：不存，算沒查成', async (t) => {
  const s = await collectKit(t);
  s.clock.now = at('2026-12-28T10:00');
  await press(s);
  s.clock.now += 60_000;
  s.fake.override = (path) => (path === POSITIONS ? [{ id: 0, code: '8801', direction: 'Buy', quantity: 1, price: 1, last_price: 1, pnl: 0, cond: 'Cash', 'x7654321': 1 }] : undefined);
  assert.equal(await press(s), 'failed');
  assert.deepEqual([view(s).accounts.flatMap((a) => a.holdings).length, manual(s)], [4, '1'], '看到的還是上一次的');
});

test('收集查最後一份時才按：收集完自己開一支接著查；那時候不能查了就說原因', async (t) => {
  const plain = await collectKit(t);
  await plain.on();
  await plain.tick();
  const total = plain.asked().length;
  for (const broken of [false, true]) {
    const s = await collectKit(t);
    await s.on();
    pressDuring(s, () => s.asked().length === total, () => { if (broken) s.links.drops++; });
    await s.tick();
    await s.idle();
    assert.deepEqual([view(s).refresh.last?.reason ?? 'ok', s.children.length, manual(s)], broken ? ['dropped', 1, '0'] : ['ok', 2, '1']);
  }
});

test('更新弄停收集：這一段、往回補都不多算一次失敗，也不記成卡住', async (t) => {
  for (const phase of ['daily', 'backfill'] as const) {
    const s = await collectKit(t);
    await s.on();
    let once = false;
    pressDuring(s, (path, body) => (phase === 'daily' ? path.endsWith('/account_balance') : String(body['begin_date'] ?? '').startsWith('2026-10')), () => { s.fake.stuck = (path) => path === POSITIONS && !once && (once = true); });
    await s.tick();
    assert.equal(view(s).refresh.last?.reason, 'timeout', phase);
    const { tried, stalled } = saved(s);
    const id = `2026-12-28/${phase}`;
    assert.deepEqual([tried[id]!.n, tried[id]!.reason, stalled], [0, 'refresh', []], phase);
    assert.equal((await s.status()).backfillError, undefined);
    assert.deepEqual((await s.status()).accounts.flatMap((a) => a.failing), [], phase);
  }
});

test('更新弄停收集時，還沒輪到的那一種以前卡住過：記號留著', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter((a) => a.account_type === 'S');
  await s.on();
  await s.tick();
  writeFileSync(s.stateFile, JSON.stringify({ ...saved(s), stalled: ['sinopac-S1/positions'] }));
  await s.restart();
  s.clock.now = at('2026-12-29T20:00');
  let hung = false;
  // 卡住過的排在最後：它前面那一份（已實現）查的時候按
  pressDuring(s, (path) => path.endsWith('/profit_loss'), () => { s.fake.stuck = (p) => p === POSITIONS && !hung && (hung = true); });
  await s.tick();
  assert.equal(view(s).refresh.last?.reason, 'timeout');
  assert.deepEqual(saved(s).stalled, ['sinopac-S1/positions']);
});

test('收集時要插進來更新，看盤剛好斷了：更新不查，補不回來的那幾種照樣查完', async (t) => {
  const s = await collectKit(t);
  await s.on();
  pressDuring(s, (path) => path.endsWith('/account_balance'), () => { s.links.drops++; });
  await s.tick();
  assert.deepEqual([view(s).refresh.last?.reason, (await s.status()).last?.reason, s.asked().map((a) => a.what)], ['dropped', 'marketDropped', ['account_balance', 'settlements', 'account_balance', 'settlements']]);
});

test('更新登入到一半，看盤斷了：不等登入完就停', async (t) => {
  const s = await collectKit(t);
  s.clock.now = at('2026-12-28T10:00');
  s.options.session = { ...s.options.session!, startTimeoutMs: 15_000, platform: { ...s.options.session!.platform!, listeners: async () => [] } };
  s.onSpawn = () => { setTimeout(() => { s.links.drops++; }, 50); };
  const from = performance.now();
  assert.equal(await press(s), 'dropped');
  assert.ok(performance.now() - from < 8_000, '半秒看一次');
});

const DATABASE = 'sinopac-accounting.database';
/** 在刪除、匯入的每一步都按一次。 */
function pressAlways(s: Kit) {
  let pressing = false;
  // 刪除會把 shioaji 的程式也刪掉：放回來，插得進去的話就真的登入得了
  const press = () => { if (pressing) return; pressing = true; s.install(); s.holdings().refresh(); pressing = false; };
  s.holdings().onChange(press);
  const { set } = s.vault;
  s.vault.set = async (name, value) => { press(); await set.call(s.vault, name, value); press(); };
}

test('刪除帳務的每一步都按「更新」：不登入、不留下資料，鑰匙與對照都清掉，之後照樣能用', async (t) => {
  const s = await collectKit(t);
  await s.on();
  s.clock.now = at('2026-12-28T10:00');
  await press(s);
  s.clock.now += 120_000;
  pressAlways(s);
  const seen: unknown[] = [];
  s.holdings().onChange(() => { seen.push(s.holdings().view()?.refresh.blocked?.reason, s.gate.holder); });
  assert.deepEqual(await s.call('accounting-delete', { sure: true }), { removed: true });
  assert.ok(seen.includes('busy') && seen.includes('delete'), '探針、確認帳戶、匯入也擋著');
  assert.equal(s.gate.holder === 'delete', false);
  assert.equal(s.vault.get(DATABASE)!, '-');
  // 做完那一刻又按了一次：是新的開始
  await s.idle();
  s.clock.now += 120_000;
  await press(s);
  assert.equal(view(s).refresh.last?.ok, true);
  assert.equal((await s.status()).dbError, undefined);
  await s.restart();
  assert.equal((await s.status()).dbError, undefined);
});

test('刪除時正在更新：停掉、不留下；上一次的結果也不留', async (t) => {
  const s = await collectKit(t);
  s.clock.now = at('2026-12-28T10:00');
  s.fake.stuck = (path) => path === POSITIONS;
  s.holdings().refresh();
  while (!s.asked().length) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(await s.call('accounting-delete', { sure: true }), { removed: true });
  assert.deepEqual([view(s).refresh.state, view(s).refresh.last, s.children.filter(alive).length, existsSync(s.dbFile)], ['idle', null, 0, false]);
});

test('刪除時收集正在跑，更新已經排著、或停下收集時才按：都不做了', async (t) => {
  for (const late of [false, true]) {
    const s = await collectKit(t);
    await s.on();
    let deleted: Promise<unknown> | undefined;
    const del = () => { deleted = s.call('accounting-delete', { sure: true }); };
    if (!late) pressDuring(s, (path) => path.endsWith('/account_balance'), del);
    else {
      // 收集登出了、還沒收尾完那一刻按（看它寫 log 的時候）
      const { push } = s.logs;
      s.logs.push = (line) => { const n = push.call(s.logs, line); if (line.includes('accounting.collect"')) s.holdings().refresh(); return n; };
      s.fake.override = (path) => { if (!deleted && path.endsWith('/account_balance')) del(); return undefined; };
    }
    await s.tick();
    assert.deepEqual(await deleted, { removed: true });
    assert.deepEqual([s.children.length, view(s).refresh.last, view(s).refresh.state, existsSync(s.dbFile)], [1, null, 'idle', false]);
  }
});

test('AC-3-5 沒打開收集、只按更新：期貨與複委託沒進資料庫，照樣說合計裡沒有它們', async (t) => {
  const s = await collectKit(t);
  s.clock.now = at('2026-12-28T10:00');
  await press(s);
  assert.deepEqual(view(s).notCovered, ['futures', 'foreign']);
  const stock = await collectKit(t);
  stock.fake.accounts = stock.fake.accounts.filter((a) => a.account_type === 'S');
  stock.clock.now = at('2026-12-28T10:00');
  await press(stock);
  assert.deepEqual(view(stock).notCovered, []);
});

test('先按過更新、幾天後才打開收集：中間不算缺', async (t) => {
  const s = await collectKit(t);
  s.clock.now = at('2026-12-14T10:00');
  await press(s);
  s.clock.now = at('2026-12-28T10:00');
  assert.deepEqual((await s.status()).accounts.map((a) => a.missingDays), [0]);
  await s.on();
  s.clock.now = at('2026-12-28T20:00');
  await s.tick();
  assert.deepEqual((await s.status()).accounts.map((a) => a.missingDays), [0, 0, 0]);
});

test('問完連線數時看盤已經斷了：不登入', async (t) => {
  const s = await collectKit(t);
  s.clock.now = at('2026-12-28T10:00');
  s.links.count = () => { s.links.connected = false; return 1; };
  assert.deepEqual([await press(s), s.children.length], ['market', 0]);
});

test('登入後查帳戶清單就被限流：當天不能再按；收集也是當天不再試', async (t) => {
  const s = await collectKit(t);
  s.clock.now = at('2026-12-28T10:00');
  s.fake.fail.set('/api/v1/auth/accounts', { status: 429 });
  assert.equal(await press(s), 'limited');
  s.clock.now += 61_000;
  await press(s);
  assert.deepEqual([view(s).refresh.blocked, s.children.length], [{ reason: 'limited' }, 1]);
  const daily = await collectKit(t);
  daily.fake.fail.set('/api/v1/auth/accounts', { status: 429 });
  await daily.on();
  await daily.tick();
  daily.clock.now += 30 * 60_000;
  await daily.tick();
  assert.deepEqual([(await daily.status()).limited, daily.children.length], [true, 1]);
});

test('帳務資料庫打不開：說得出來，不會長得像沒有庫存', async (t) => {
  const s = await collectKit(t);
  s.clock.now = at('2026-12-28T10:00');
  await press(s);
  assert.equal(view(s).problem, undefined);
  // 鑰匙換成別台的
  await s.vault.set(FILE_KEY, Buffer.alloc(32, 7).toString('base64'));
  await s.restart();
  let told = 0;
  s.holdings().onChange(() => { told++; });
  await s.tick();
  assert.deepEqual([view(s).accounts, view(s).problem, told > 0], [[], 'database', true]);
});
