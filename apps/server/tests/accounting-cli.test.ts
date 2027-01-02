// 帳務收集的管理指令從 istock-admin 跑（真的程序、真的管理通道、對假的券商）：印出來的樣子、要人輸入的那兩個、什麼不能印。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AdminError, createAdminChannel } from '../src/admin/channel.ts';
import type { AdminCommand } from '../src/admin/channel.ts';
import type { AnalysisStatus } from '../src/analysis/status.ts';
import { currentPlatform } from '../src/platform/index.ts';
import { at, collectKit } from './support/collect-kit.ts';

const CLI = fileURLToPath(new URL('../src/admin-cli.ts', import.meta.url));

async function setup(t: Parameters<typeof collectKit>[0], over: Parameters<typeof collectKit>[1] = {}, more: Record<string, AdminCommand> = {}) {
  const s = await collectKit(t, over);
  let channel: ReturnType<typeof createAdminChannel> | undefined;
  const listen = async () => {
    await channel?.close();
    channel = createAdminChannel({ dataDir: s.dataDir, platform: currentPlatform(), commands: { ...s.commands(), ...more } });
    await channel.listen();
  };
  await listen();
  t.after(() => channel?.close());
  const cli = (args: string[], input = '') => new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args, '--data-dir', s.dataDir], { stdio: ['pipe', 'pipe', 'pipe'] });
    const got = { out: '', err: '' };
    child.stdout.on('data', (d: Buffer) => { got.out += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { got.err += d.toString(); });
    const timer = setTimeout(() => { child.kill(); reject(new Error(`${args[0]}：20 秒沒有結束：${got.err}`)); }, 20_000);
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, ...got }); });
    child.stdin.end(input);
  });
  return { ...s, kit: s, cli, listen };
}

test('accounting-auto、accounting-status：印代稱、日期、個數與原因，不印帳號、代號、金額；多寫、寫錯的不送', async (t) => {
  const { kit, clock, cli } = await setup(t, { backfillYears: undefined });
  clock.now = at('2026-12-28T12:00');
  let got = await cli(['accounting-auto', 'on']);
  assert.equal(got.code, 0, got.err);
  assert.match(got.out, /^每天自動收集帳務：開著\n還沒跑過\n下一次：2026-12-28 20:00/);
  clock.now = at('2026-12-28T20:00');
  await kit.tick();
  got = await cli(['accounting-status']);
  assert.match(got.out, /上次：2026-12-28 20:00｜成功｜\d+ 次查詢/);
  assert.match(got.out, /sinopac-S1（證券）｜最後查到 2026-12-28 20:00\n {2}存了幾天：餘額 1 天（到 2026-12-28）、交割款 1 天（到 2026-12-28）、庫存 1 天（到 2026-12-28）\n {2}沒有缺的日子\n {2}已實現：2011-12-01 到 2026-12-28 都查過｜往回補：補完了（往前 15 年，到 2011 年）｜查得到的最早平倉在 2024 年\n/);
  for (const secret of ['7654321', '8801', '57000', '1234567', '虛構']) assert.ok(!got.out.includes(secret), secret);
  assert.match((await cli(['accounting-auto', 'off'])).out, /^每天自動收集帳務：關著\n上次/);
  got = await cli(['accounting-backfill']);
  assert.deepEqual([got.code, got.err.includes('先跑 accounting-auto on')], [1, true]);
  for (const args of [['accounting-status', 'x'], ['accounting-auto'], ['accounting-auto', 'yes'], ['accounting-delete', 'all']]) assert.equal((await cli(args)).code, 2, args.join(' '));
});

test('accounting-delete：沒有輸入 delete 就不刪；刪完列出刪不到的', async (t) => {
  const { kit, dbFile, cli } = await setup(t);
  await kit.on();
  await kit.tick();
  for (const input of ['', 'y\n']) {
    const got = await cli(['accounting-delete'], input);
    assert.deepEqual([got.code, got.out.trim(), existsSync(dbFile)], [1, '沒有刪', true]);
  }
  const got = await cli(['accounting-delete'], 'delete\n');
  assert.deepEqual([got.code, existsSync(dbFile)], [0, false]);
  assert.match(got.out, /都刪掉了[^]*刪不到的[^]*匯出過的/);
});

test('accounting-confirm：一個代稱問一次，選錯的再問，選完印對照；先提醒不要貼出去', async (t) => {
  const s = await setup(t);
  await s.kit.on();
  await s.kit.tick();
  assert.match((await s.cli(['accounting-confirm'])).out, /^下面有帳號的最後兩碼：不要把這一段貼[^\n]*\n都對好了：\n[^]*sinopac-S1（證券）：帳號最後兩碼 21/);
  rmSync(s.stateFile);
  const { createMemoryVault } = await import('../src/vault/vault.ts');
  const vault = createMemoryVault();
  for (const name of s.vault.names().filter((n) => !n.includes('account-'))) await vault.set(name, s.vault.get(name)!);
  s.clock.now = at('2026-12-29T12:00');
  await s.kit.restart({ vault: () => vault });
  await s.listen();
  await s.kit.on();
  // 只回答一個就結束：什麼都沒改。照代稱的順序問：期貨（2 號）、複委託（3 號）、證券（1 號）。
  let got = await s.cli(['accounting-confirm'], '2\n');
  assert.deepEqual([got.code, /沒有選完/.test(got.out), vault.names().some((n) => n.includes('account-'))], [1, true, false]);
  got = await s.cli(['accounting-confirm'], '1\n2\n0\n1\n');
  assert.equal(got.code, 0, got.err);
  assert.match(got.err, /sinopac-F1（期貨） 是哪一個？輸入 2，都不是就輸入 0：/);
  assert.match(got.out, /^[^]*不要把這一段貼[^]*都對好了：\n {2}sinopac-F1（期貨）：帳號最後兩碼 87\n {2}sinopac-H1（複委託）：這台沒有這個帳戶\n {2}sinopac-S1（證券）：帳號最後兩碼 21\n$/);
  assert.match((await s.cli(['accounting-status'])).out, /下一次/);
});

test('accounting-export、accounting-import：印個數，不印路徑、代號、帳號；看不出是不是同一個帳戶時問，沒有回 yes 就不動', async (t) => {
  const [old, s] = [await setup(t), await setup(t)];
  for (const one of [old, s]) { one.kit.fake.accounts = one.kit.fake.accounts.filter((a) => a.account_type === 'S'); await one.kit.on(); await one.kit.tick(); }
  const dir = mkdtempSync(join(tmpdir(), 'istock-export-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const args of [['accounting-export'], ['accounting-import'], ['accounting-export', dir, dir], ['accounting-import', dir, '--csv'], ['accounting-status', '--csv']]) assert.equal((await s.cli(args)).code, 2, args.join(' '));
  let got = await old.cli(['accounting-export', dir, '--csv']);
  assert.match(got.out, /^匯出好了：你給的資料夾裡多了一層 istock-accounting-20261228-200000，裡面 \d+ 個檔\n裡面是真的持股與金額/);
  const file = join(dir, 'istock-accounting-20261228-200000', 'accounting.sqlite');
  for (const answer of ['', 'y\n']) {
    got = await s.cli(['accounting-import', file], answer);
    assert.deepEqual([got.code, got.out.trim()], [1, '沒有匯入，什麼都沒改']);
    assert.match(got.err, /sinopac-S1（證券）：檔裡的和現在的是同一個帳戶嗎？[^\n]*已實現有 \d+ 筆一樣、0 筆只有一邊有/);
  }
  got = await s.cli(['accounting-import', file], 'yes\n');
  assert.match(got.out, /^匯入好了：加了 \d+ 次查詢、\d+ 筆原始紀錄[^]*在確認以前不會收集：跑 accounting-confirm，確認 sinopac-S1 是哪個帳戶/);
  assert.match((await s.cli(['accounting-import', file])).out, /^檔裡的現在都已經有了/);
  for (const secret of ['7654321', '8801', dir]) assert.ok(!`${got.out}${got.err}`.includes(secret), secret);
});

test('analysis-status：印算到哪天、哪幾種算不出來與要看的個數；沒算成、多寫參數的說得出來', async (t) => {
  let answer: () => AnalysisStatus = () => ({
    state: 'ok', sources: { prices: '2026-12-28', actions: '2026-12-25', dividends: '2026-12-24', positions: '2026-12-29', realized: null }, through: '2026-12-25', since: '2024-01-02', counts: { realized: 12, openLots: 3, instruments: 4, closed: 9, open: 2 },
    coarse: [{ reason: 'dividendUnknown', items: 2, unknown: 1, instruments: 1, from: '2024', to: '2026' }, { reason: 'noPrice', items: 1, unknown: 0, instruments: 1, from: '2025', to: '2025' }, { reason: 'eventUnknown', items: 1, unknown: 1, instruments: 1 }],
    checks: { prices: { open: { lots: 3, near: 1, far: 2, unseen: 0 }, closed: { lots: 20, near: 4, far: 5, unseen: 6 } }, quantity: 1, jumps: 2, unsplit: 3,
      unsplitBy: [{ basis: 'list', count: 2, from: '2024', to: '2026', percents: [[30, 1], [120, 1]], unknown: 0, small: 1, cashDayTrade: 2, marginDayTrade: 0 }, { basis: 'net', count: 1, from: '2024', to: '2024', percents: [[-5, 4], [0, 7], [300, 5]], unknown: 6, small: 0, cashDayTrade: 0, marginDayTrade: 1 }],
      included: { without: 7, with: 1, followed: 2, unknown: 9, noInterest: 4, netPrice: 3, looksNet: 5, looksGross: 6, moved: 8, looksMoved: 10, looksKept: 11 }, crossed: { cash: { closed: { stock: 1, rights: 2, resized: 3, pending: 4, missing: 21 }, open: { stock: 5, rights: 6, resized: 7, pending: 8, missing: 22 } }, margin: { closed: { stock: 9, rights: 10, resized: 11, pending: 12, missing: 23 }, open: { stock: 13, rights: 14, resized: 15, pending: 16, missing: 24 } } }, unmatchedReceived: 4, totals: false, plans: { list: 1, net: 2, unknown: 5 }, suggestLong: 6 }, cost: { seconds: 0.4, readSeconds: 0.3, memoryMB: 30, pauseMs: 2 },
  });
  const { cli } = await setup(t, {}, { 'analysis-status': () => answer() });
  const got = await cli(['analysis-status']);
  assert.deepEqual([got.code, got.out.trimEnd().split('\n')], [0, [
    '算到 2026-12-25，從 2024-01-02 起', '日 K 更新到 2026-12-28｜公司行動更新到 2026-12-25｜股利更新到 2026-12-24', '帳務的庫存查到 2026-12-29｜已實現查到 （還沒查齊）', '帳務：平倉 12 筆、還沒賣的 3 批、4 檔｜不算標成長期持有的：算得出勝負的 9 段、還抱著（有明細的）2 段',
    '算不出每天部位、只有總數的：', '  抱著的期間有除權息，每股多少還不知道：2 項（1 檔，2024～2026 年；其中 1 項還不知道賺賠）', '  沒有收盤價：1 項（1 檔，2025 年）', '  除權息、減資或分割還沒查齊，或股數和庫存對不上：1 項（1 檔；其中 1 項還不知道賺賠）',
    '每天加起來和總數不一樣：算法有錯，回報給 AI', '買賣價和那天的最高最低比（超出一點的多半是零股、盤後，照算；差兩倍以上的不照算；那天沒有行情、換幾股還不知道的比不了）：', '  還沒賣的 3 批：差兩倍以上 2、超出一點 1、比不了 0', '  平倉的 20 批：差兩倍以上 5、超出一點 4、比不了 6', '推出來的股數和存下的庫存不一樣：1 檔', '沒有公司行動、一天卻漲跌太多：2 次', '賣出的費用拆不出稅與手續費：3 筆',
    '  照還沒打折的算：2 筆（2024～2026 年）｜扣掉稅以後，剩的是公定手續費（0.1425%）的：約 30% 1 筆、約 120% 1 筆、小額（公定不到 20 元，不比）1 筆｜其中現股當沖 2 筆、融資當沖 0 筆', '  照已經打過折的算：1 筆（2024 年）｜扣掉稅以後，剩的是公定手續費（0.1425%）的：比稅還少 4 筆、約 0% 7 筆、三倍以上 5 筆、算不出來 6 筆｜其中現股當沖 0 筆、融資當沖 1 筆', '抱過除息的融資平倉，券商的損益：看得出沒含股利 7 筆、看得出含了 1 筆、照其他筆的 2 筆、分不出來 9 筆（其中明細沒寫利息的 4 筆、買進價可能扣過股利或看不出來的 3 筆、除權時股數可能換過的 8 筆）；買進價像扣過股利的 5 筆、沒有扣過的 6 筆', '抱過除權的融資平倉，原本那一批的股數：像換過的 10 筆、沒有換過的 11 筆',
    '抱著的期間遇到的（同一筆可能算在好幾種，融券不算；數字還沒補齊的可能是前面任何一種，也可能只是現金股利；數不到的是沒有買進明細、日子對不上或沒有行情）：', '  現股賣掉的：除權配股 1 筆、現金增資 2 筆、減資或分割 3 筆、官方的數字還沒補齊 4 筆、數不到 21 筆', '  現股還抱著的：除權配股 5 批、現金增資 6 批、減資或分割 7 批、官方的數字還沒補齊 8 批、數不到 22 批',
    '  融資賣掉的：除權配股 9 筆、現金增資 10 筆、減資或分割 11 筆、官方的數字還沒補齊 12 筆、數不到 23 筆', '  融資還抱著的：除權配股 13 批、現金增資 14 批、減資或分割 15 批、官方的數字還沒補齊 16 批、數不到 24 批', '你填的實收沒有照算（對不到除息日，或那一檔有明細對不上的）：4 筆',
    '手續費折扣：填了 8 份；券商給的手續費還沒打折的 1、已經打過折的 2、分不出來的 5', '抱超過一年、沒賣過，可以標成長期持有的：6 檔', '花了 0.4 秒（讀帳務 0.3 秒）｜記憶體最多多 30 MB｜行情最久停頓 2 毫秒',
  ]]);
  const full = answer();
  answer = () => ({ ...full, checks: { ...full.checks!, included: { without: 0, with: 0, followed: 0, unknown: 2, noInterest: 0, netPrice: 0, looksNet: 0, looksGross: 0, moved: 0, looksMoved: 0, looksKept: 0 } } });
  const quiet = (await cli(['analysis-status'])).out;
  assert.match(quiet, /照其他筆的 0 筆、分不出來 2 筆；買進價像扣過股利的 0 筆、沒有扣過的 0 筆\n/);
  assert.ok(!quiet.includes('原本那一批的股數'), '沒有抱過除權的不印');
  for (const part of [{ moved: 1 }, { looksMoved: 2 }, { looksKept: 3 }]) {
    answer = () => ({ ...full, checks: { ...full.checks!, included: { without: 0, with: 0, followed: 0, unknown: 2, noInterest: 0, netPrice: 0, looksNet: 0, looksGross: 0, moved: 0, looksMoved: 0, looksKept: 0, ...part } } });
    const { out } = await cli(['analysis-status']);
    assert.deepEqual([out.includes('除權時股數可能換過的 1 筆）'), out.includes('像換過的 2 筆、沒有換過的 0 筆'), out.includes('像換過的 0 筆、沒有換過的 3 筆')], ['moved', 'looksMoved', 'looksKept'].map((k) => k in part));
  }
  answer = () => ({ ...full, checks: { ...full.checks!, included: { without: 0, with: 0, followed: 0, unknown: 2, noInterest: 0, netPrice: 1, looksNet: 1, looksGross: 0, moved: 0, looksMoved: 0, looksKept: 0 } } });
  assert.match((await cli(['analysis-status'])).out, /分不出來 2 筆（其中明細沒寫利息的 0 筆、買進價可能扣過股利或看不出來的 1 筆、除權時股數可能換過的 0 筆）；買進價像扣過股利的 1 筆、沒有扣過的 0 筆\n/);
  answer = () => ({ state: 'noAccounts', sources: { prices: null, actions: null, dividends: null } });
  assert.match((await cli(['analysis-status'])).out, /^還沒算：還沒有證券帳戶的帳務：先照 accounting-status 收集\n日 K 更新到 （還沒抓過）/);
  answer = () => { throw new AdminError('沒有算成（timeout）'); };
  const failed = await cli(['analysis-status']);
  assert.deepEqual([failed.code, failed.err.includes('沒有算成（timeout）')], [1, true]);
  assert.equal((await cli(['analysis-status', 'x'])).code, 2);
});
