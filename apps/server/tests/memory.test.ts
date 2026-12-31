// 伺服器省記憶體的設定（記憶體那一串，docs/tasks/results/server-memory.md）：新生代上限的參數、轉好的程式存起來重用。
// 逐筆保留區只留裝置訂過的那幾條，測在 bus.test.ts。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cacheDirFor, checkActive } from '../src/compile-cache-rules.cjs';
import { memorySettingsText, NODE_FLAGS, RETURN_THREAD_MEMORY, semiSpaceMb, SEMI_SPACE_MB } from '../src/memory-settings.ts';

const MAIN = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const REPO = join(dirname(MAIN), '..', '..', '..');
const PRELOAD = fileURLToPath(new URL('../src/compile-cache-preload.cjs', import.meta.url));

test('服務設定的 node 參數（installer/dev-service.ps1 的 $NodeFlags）和伺服器認的一樣', () => {
  const script = readFileSync(join(REPO, 'installer', 'dev-service.ps1'), 'utf8');
  const m = /^\$NodeFlags = @\(([^)]*)\)$/m.exec(script);
  assert.ok(m, '找得到 $NodeFlags');
  assert.deepEqual([...m[1]!.matchAll(/'([^']*)'/g)].map((x) => x[1]), [...NODE_FLAGS]);
  assert.equal(semiSpaceMb(NODE_FLAGS), SEMI_SPACE_MB);
});

test('啟動參數裡的新生代上限：= 與分開兩種寫法、底線的寫法；沒給是 undefined', () => {
  assert.equal(semiSpaceMb([]), undefined);
  assert.equal(semiSpaceMb(['--max-semi-space-size=4']), 4);
  assert.equal(semiSpaceMb(['--max-semi-space-size', '8']), 8);
  assert.equal(semiSpaceMb(['--max_semi_space_size=2']), 2);
  assert.equal(semiSpaceMb(['--max-old-space-size=4']), undefined);
  assert.match(memorySettingsText(['--max-semi-space-size=4'], '/x/v26'), /^新生代上限 4 MB｜轉好的程式存起來重用$/);
  assert.match(memorySettingsText([], undefined), /新生代沒有設上限.*-Update/);
  assert.match(memorySettingsText([], undefined), /轉好的程式沒有存起來/);
});

test('背景執行緒關掉之後，用過的記憶體還給系統（容器的啟動參數；交易分析算好的一陣子沒人看就放掉）', { skip: process.platform !== 'linux' && '只有 Linux 主機加這個參數' }, () => {
  const script = `
    const { Worker } = require('node:worker_threads');
    const mb = () => process.memoryUsage.rss() / 1048576;
    const start = mb();
    const worker = new Worker("const a = []; for (let i = 0; i < 1e6; i++) a.push({ i, x: i / 3, s: 's' + i }); const { parentPort } = require('node:worker_threads'); parentPort.on('message', () => a.length); parentPort.postMessage(0);", { eval: true });
    worker.once('message', async () => { const held = mb() - start; await worker.terminate(); setTimeout(() => console.log(JSON.stringify([held, mb() - start])), 300); });`;
  const result = spawnSync(process.execPath, [...NODE_FLAGS, RETURN_THREAD_MEMORY, '-e', script], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const [held, left] = JSON.parse(result.stdout) as [number, number];
  assert.ok(held > 80 && left < held / 2, `用的時候多 ${Math.round(held)} MB，關掉之後多 ${Math.round(left)} MB`);
});

test('存轉好的程式的資料夾：參數給的、完整的路徑、已經存在才放（不建立）；自我檢查不放；後面的參數算', (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'istock-cc-'))); // Windows 的暫存資料夾可能是短檔名（8.3），檢查資料夾時會展開成長的
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const dir = join(base, 'cache');
  assert.equal(cacheDirFor([]), undefined, '沒給');
  assert.equal(cacheDirFor(['--data-dir', base]), undefined, '只給伺服器資料夾不放（第五輪 1）');
  assert.equal(cacheDirFor(['--compile-cache-dir', dir]), undefined, '還不存在');
  assert.equal(existsSync(dir), false, '沒有建');
  mkdirSync(dir);
  assert.equal(cacheDirFor(['--compile-cache-dir', dir, '--port', '0']), dir);
  assert.equal(cacheDirFor([`--compile-cache-dir=${dir}`]), dir);
  assert.equal(cacheDirFor(['--compile-cache-dir', join(base, 'nope'), '--compile-cache-dir', dir]), dir, '最後一個算');
  assert.equal(cacheDirFor(['--self-check', '--compile-cache-dir', dir]), undefined);
  assert.equal(cacheDirFor(['--compile-cache-dir', 'relative']), undefined);
  assert.equal(cacheDirFor(['--compile-cache-dir', '\\cache']), undefined, '沒有磁碟代號（第六輪 3）');
  assert.equal(cacheDirFor(['--compile-cache-dir', `${dir}/.`]), undefined, '不是整理過的寫法');
  assert.equal(cacheDirFor(['--', '--compile-cache-dir', dir]), undefined, '-- 之後的不是選項（第六輪 7）');
  assert.equal(cacheDirFor(['--compile-cache-dir', dir, '--', '--compile-cache-dir', join(base, 'nope')]), dir);
});

test('存的資料夾本身或裡面有連結、或不是資料夾：不放；Node 實際用的要對得上（獨立查核第 1 點）', (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'istock-cc-link-')));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const cache = join(base, 'cache');
  const elsewhere = join(base, 'elsewhere');
  mkdirSync(elsewhere);
  const args = ['--compile-cache-dir', cache];
  // Windows 用目錄連結點（不用系統管理員）；lstat 一樣當成符號連結。
  symlinkSync(elsewhere, cache, 'junction');
  assert.equal(cacheDirFor(args), undefined, '本身是連結');
  rmSync(cache);
  writeFileSync(cache, '');
  assert.equal(cacheDirFor(args), undefined, '是檔案');
  rmSync(cache);
  mkdirSync(cache);
  assert.equal(cacheDirFor(args), cache);
  // 上層經過連結（第六輪 3）：真正的位置和寫法不一樣，不放。
  const via = join(base, 'via');
  symlinkSync(base, via, 'junction');
  assert.equal(cacheDirFor(['--compile-cache-dir', join(via, 'cache')]), undefined, '上層是連結');

  // Node 已經開了的（外面的環境變數）：要是這個資料夾底下的版本資料夾、不是連結。
  const version = join(cache, 'v0-test');
  assert.equal(checkActive(args, undefined), undefined, '沒開');
  mkdirSync(version);
  assert.equal(checkActive(args, version), undefined, '對得上');
  assert.match(checkActive(args, join(elsewhere, 'v0-test')) ?? '', /不啟動.*NODE_COMPILE_CACHE/, '別的資料夾');
  assert.match(checkActive([], version) ?? '', /不啟動/, '開了卻沒給參數');
  assert.match(checkActive(args, join(via, 'cache', 'v0-test')) ?? '', /不啟動/, 'Node 用的路徑經過連結、位置相同也不放（第六輪 3）');
  assert.equal(checkActive(['--self-check', ...args], version), undefined, '自我檢查帶著對的也放行（第二輪 8）');
  // 裡面有連結（第二輪 1）：Node 開的與伺服器自己開的都不用。
  symlinkSync(elsewhere, join(version, 'inner'), 'junction');
  assert.match(checkActive(args, version) ?? '', /不啟動/, '版本資料夾裡有連結');
  assert.equal(cacheDirFor(args), undefined, '裡面有連結：自己也不開');
  rmSync(join(version, 'inner'));
  assert.equal(cacheDirFor(args), cache);
  symlinkSync(elsewhere, join(cache, 'v1-other'), 'junction');
  assert.match(checkActive(args, version) ?? '', /不啟動/, '別的版本資料夾是連結（第三輪 3）');
  rmSync(join(cache, 'v1-other'));
  rmSync(version, { recursive: true });
  symlinkSync(elsewhere, version, 'junction');
  assert.match(checkActive(args, version) ?? '', /不啟動/, '版本資料夾是連結');
  assert.equal(cacheDirFor(args), undefined, '版本資料夾是連結：自己也不開');
});

/** 跑一次伺服器（模擬行情快轉 1 秒）。 */
function runServer(nodeArgs: string[], serverArgs: string[], env: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, [...nodeArgs, MAIN, '--port', '0', '--clock', 'fast', '--speed', '60', '--run-for', '1', ...serverArgs], { encoding: 'utf8', timeout: 60_000, env });
}

test('外面的環境變數開了別的資料夾：不啟動、說原因（exit 1）', (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'istock-cc-env-')));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const dir = join(base, 'server');
  const cache = join(base, 'cache');
  mkdirSync(dir);
  mkdirSync(cache);
  const childEnv = { ...process.env };
  childEnv.NODE_COMPILE_CACHE = join(base, 'elsewhere');
  const serverArgs = ['--data-dir', dir, '--compile-cache-dir', cache];
  const result = runServer(['--require', PRELOAD], serverArgs, childEnv);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /轉好的程式存的資料夾.*不啟動/);
  // 指到參數給的那個：照常啟動。
  childEnv.NODE_COMPILE_CACHE = cache;
  const ok = runServer(['--require', PRELOAD], serverArgs, childEnv);
  assert.equal(ok.status, 0, ok.stderr);
});

test('第二次啟動起用存起來的：放在參數給的資料夾，主執行緒與儲存的背景執行緒都用', (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'istock-cc-run-')));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const dir = join(base, 'server');
  const cache = join(base, 'cache');
  mkdirSync(dir);
  // 跑測試的環境有 NODE_COMPILE_CACHE 的話拿掉：要測的是伺服器自己開的。
  const childEnv = { ...process.env };
  delete childEnv.NODE_COMPILE_CACHE;
  const run = () => runServer([...NODE_FLAGS, '--require', PRELOAD], ['--data-dir', dir, '--compile-cache-dir', cache], childEnv);
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  assert.equal(existsSync(cache), false, '資料夾還不存在：不放、不建（權限要由安裝腳本設）');
  mkdirSync(cache);
  const second = run();
  assert.equal(second.status, 0, second.stderr);
  const versions = readdirSync(cache);
  assert.equal(versions.length, 1, '一個 Node 版本一個子資料夾');
  const files = readdirSync(join(cache, versions[0]!));
  assert.ok(files.length > 50, `存了主執行緒與背景執行緒載入的程式（${files.length} 個）`);
  assert.equal(readdirSync(dir).includes('cache'), false, '伺服器資料夾裡不放');
  // NODE_DEBUG_NATIVE=COMPILE_CACHE 是 Node 印每個檔有沒有用到存起來的除錯輸出（toolchain 固定的版本）：儲存的背景執行緒也用到了。
  childEnv.NODE_DEBUG_NATIVE = 'COMPILE_CACHE';
  const third = run();
  assert.equal(third.status, 0, third.stderr);
  assert.match(third.stderr, /retrieving transpile cache for StrippedTypeScript \S*writer-worker\.ts\.\.\.success/);
  assert.match(third.stderr, /retrieving transpile cache for StrippedTypeScript \S*reader-worker\.ts\.\.\.success/);
  assert.match(third.stderr, /retrieving transpile cache for StrippedTypeScript \S*run\.ts\.\.\.success/);
  // 在 main.ts 之前開（--require）：main.ts 自己也不必再轉。
  assert.match(third.stderr, /retrieving transpile cache for StrippedTypeScript \S*main\.ts\.\.\.success/);
  assert.equal(readdirSync(join(cache, versions[0]!)).length, files.length, '沒改過的程式不再多存');
});
