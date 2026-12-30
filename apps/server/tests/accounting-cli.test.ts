// 帳務收集的管理指令從 istock-admin 跑（真的程序、真的管理通道、對假的券商）：印出來的樣子、要人輸入的那兩個、什麼不能印。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAdminChannel } from '../src/admin/channel.ts';
import { currentPlatform } from '../src/platform/index.ts';
import { at, collectKit } from './support/collect-kit.ts';

const CLI = fileURLToPath(new URL('../src/admin-cli.ts', import.meta.url));

async function setup(t: Parameters<typeof collectKit>[0], over: Parameters<typeof collectKit>[1] = {}) {
  const s = await collectKit(t, over);
  let channel: ReturnType<typeof createAdminChannel> | undefined;
  const listen = async () => {
    await channel?.close();
    channel = createAdminChannel({ dataDir: s.dataDir, platform: currentPlatform(), commands: s.commands() });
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
