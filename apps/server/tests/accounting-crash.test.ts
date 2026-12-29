// 帳務收集的硬殺（docs/tasks/accounting.md AC-2-9）：子程序跑到一半真的被 SIGKILL，資料庫要打得開、沒有存一半的，接著跑完和一次跑完的一樣。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { currentPlatform } from '../src/platform/index.ts';
import { collectKit } from './support/collect-kit.ts';

const CHILD = fileURLToPath(new URL('support/collect-child.ts', import.meta.url));
type Kit = Awaited<ReturnType<typeof collectKit>>;
/** 整理層與「哪幾天查過」；查詢的編號、時間不比（兩邊本來就不同）。 */
const result = (s: Kit) => ['SELECT * FROM realized ORDER BY 1', 'SELECT * FROM trade ORDER BY 1', 'SELECT * FROM closed_lot ORDER BY 1, 2',
  "SELECT account, what, day, state FROM covered_day ORDER BY 1, 2, 3", 'SELECT * FROM open_lot ORDER BY 1, 2, 3'].map((sql) => s.query(sql));
const only = (s: Kit) => { s.fake.accounts = s.fake.accounts.filter((a) => a.account_type === 'S'); };

test('AC-2-9 收集到一半被硬殺好幾次：每次都打得開、沒有存一半的；恢復後馬上接著補，最後和一次跑完的一樣', async (t) => {
  const whole = await collectKit(t);
  only(whole);
  await whole.on();
  await whole.tick();

  const dataDir = mkdtempSync(join(tmpdir(), 'istock-crash-'));
  currentPlatform().preparePrivateDir(dataDir);
  const pids: number[] = [];
  t.after(() => { for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* 已經結束了 */ } } });
  // 第 2 個請求是帳戶之後的第一種；再過幾毫秒正在寫。後面幾次在往回補的途中。
  for (const [nth, delay] of [[2, 0], [3, 3], [5, 1], [8, 4], [12, 2], [15, 5]] as const) {
    const child = spawn(process.execPath, [CHILD, dataDir, String(nth), String(delay)], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (d: Buffer) => { out += d.toString(); });
    const signal = await new Promise<string | null>((resolve) => { child.once('close', (_code, s) => resolve(s)); });
    pids.push(...out.split('\n').map(Number).filter((n) => n > 0));
    if (process.platform !== 'win32') assert.equal(signal, 'SIGKILL');
    assert.ok(!out.includes('done'), '真的是途中被殺的');
  }
  const s = await collectKit(t, {}, dataDir);
  only(s);
  await s.vault.set('sinopac-accounting.account-s1', '9X9Z|7654321');
  await s.rememberDatabase();
  const status = await s.status();
  assert.deepEqual([status.on, status.broken, status.dbError], [true, false, undefined], '開關還開著、設定讀得懂、資料庫打得開');
  assert.deepEqual(s.query('PRAGMA integrity_check'), ['ok']);
  assert.deepEqual(s.query("SELECT COUNT(*) FROM fetch f WHERE f.status = 'ok' AND f.query = 'positions' AND (SELECT COUNT(*) FROM fetch d WHERE d.parent_fetch = f.id) <> 4"), ['0'], '清單和它的明細一起存的，不會只有一半');
  const stored = Number(s.query('SELECT COUNT(*) FROM fetch')[0]);
  assert.ok(stored > 0, '被殺之前存好的還在');
  await s.tick();
  const done = await s.status();
  assert.deepEqual([done.last?.reason, done.accounts[0]!.backfill, done.accounts[0]!.missing], ['ok', 'done', []]);
  assert.deepEqual(s.query("SELECT COUNT(*) FROM fetch WHERE query = 'balance'"), ['1'], '已經存好的不重查');
  assert.deepEqual(result(s), result(whole));
});

test('設定檔壞了：當成關著、狀態講出來，資料庫還在；重新打開就好', async (t) => {
  const s = await collectKit(t);
  only(s);
  await s.on();
  await s.tick();
  const { writeFileSync } = await import('node:fs');
  writeFileSync(s.stateFile, '');
  await s.restart();
  let status = await s.status();
  assert.deepEqual([status.on, status.broken, status.accounts[0]!.kinds[0]!.days], [false, true, 1]);
  await s.on();
  status = await s.status();
  assert.deepEqual([status.on, status.broken], [true, false]);
});
