// 平台的探針（docs/tasks/skeleton.md 第 1 段第 6 點、〈平台事實〉）：Linux 與 Windows 的 CI 都跑。
// node:sqlite 的 WAL、內建的 backup()、背景執行緒裡的唯讀連線；伺服器的自我檢查。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { backup, DatabaseSync } from 'node:sqlite';
import { linux } from '../src/platform/linux/index.ts';
import { windows } from '../src/platform/windows/index.ts';
import { selfCheck } from '../src/self-check.ts';

test('node:sqlite：WAL、寫 1 萬列、backup()、integrity_check、背景執行緒裡開唯讀連線讀', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'istock-sqlite-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'market.sqlite');
  const db = new DatabaseSync(file);
  assert.equal((db.prepare('PRAGMA journal_mode = WAL').get() as { journal_mode: string }).journal_mode, 'wal');
  db.exec('CREATE TABLE bar (instrument TEXT NOT NULL, start INTEGER NOT NULL, close INTEGER NOT NULL, PRIMARY KEY (instrument, start))');
  const insert = db.prepare('INSERT INTO bar VALUES (?, ?, ?)');
  db.exec('BEGIN');
  for (let i = 0; i < 10_000; i++) insert.run(`SIM:A${String((i % 100) + 1).padStart(3, '0')}`, 1796086800000000 + Math.floor(i / 100) * 60_000_000, 4800 + (i % 7));
  db.exec('COMMIT');

  const copy = join(dir, 'backup.sqlite');
  await backup(db, copy);
  const restored = new DatabaseSync(copy, { readOnly: true });
  assert.equal((restored.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check, 'ok');
  assert.equal((restored.prepare('SELECT COUNT(*) AS n FROM bar').get() as { n: number }).n, 10_000);
  restored.close();

  // 主執行緒還開著寫入的連線時，背景執行緒另開唯讀的連線讀（第 3 段的 K 線歷史就這樣讀）。
  const worker = new Worker(
    `const { workerData, parentPort } = require('node:worker_threads');
     const { DatabaseSync } = require('node:sqlite');
     const db = new DatabaseSync(workerData, { readOnly: true });
     let n = 0, sum = 0;
     for (const row of db.prepare('SELECT close FROM bar ORDER BY instrument, start').iterate()) { n++; sum += row.close; }
     db.close();
     parentPort.postMessage({ n, sum });`,
    { eval: true, workerData: file },
  );
  const result = await new Promise<{ n: number; sum: number }>((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject); });
  // 4800 + (i % 7) 加總 1 萬列：4800 × 10000 + (0+…+6) × 1428 + (0+…+3)。
  assert.deepEqual(result, { n: 10_000, sum: 48_000_000 + 21 * 1428 + 6 });
  db.close();
});

test('自我檢查失敗時不印本機路徑：暫存資料夾不存在時 node:sqlite 那一項只印錯誤代碼', (t) => {
  const parent = mkdtempSync(join(tmpdir(), 'istock-no-tmp-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const missing = join(parent, 'missing-dir-for-self-check');
  const main = fileURLToPath(new URL('../src/main.ts', import.meta.url));
  const result = spawnSync(process.execPath, [main, '--self-check'], { encoding: 'utf8', env: { ...process.env, TMPDIR: missing, TEMP: missing, TMP: missing } });
  const output = result.stdout + result.stderr;
  assert.equal(result.status, 1, output);
  assert.match(output, /沒通過｜node:sqlite（WAL）｜錯誤代碼 ENOENT/);
  assert.ok(!output.includes('missing-dir-for-self-check') && !output.includes(parent), output);
});

test('伺服器的自我檢查每一項都通過', async () => {
  const results = await selfCheck();
  assert.deepEqual(results.filter((r) => !r.ok), []);
  assert.equal(results.length, 4);
});

test('保管處的檔放在哪裡：改了的話，更新後舊的檔讀不到，存過的金鑰看起來像不見了', () => {
  assert.equal(windows.vaultFile('C:\\data'), 'C:\\data\\vault.json');
  assert.equal(linux.vaultFile('/data'), '/data/vault.json');
});
