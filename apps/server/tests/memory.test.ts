// 伺服器省記憶體的設定（記憶體那一串，docs/tasks/results/server-memory.md）：新生代上限的參數、轉好的程式存起來重用。
// 逐筆保留區只留裝置訂過的那幾條，測在 bus.test.ts。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMPILE_CACHE_DIR, compileCacheDir } from '../src/compile-cache.ts';
import { memorySettingsText, NODE_FLAGS, semiSpaceMb, SEMI_SPACE_MB } from '../src/memory-settings.ts';
import { currentPlatform } from '../src/platform/index.ts';

const MAIN = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const REPO = join(dirname(MAIN), '..', '..', '..');
const options = { env: {}, home: homedir(), platform: currentPlatform() };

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
  assert.match(memorySettingsText(['--max-semi-space-size=4'], { NODE_COMPILE_CACHE: '/x' }), /^新生代上限 4 MB｜轉好的程式存起來重用$/);
  assert.match(memorySettingsText([], {}), /新生代沒有設上限.*-Update/);
  assert.match(memorySettingsText([], {}), /轉好的程式沒有存起來/);
});

test('存轉好的程式的資料夾：伺服器的資料夾已經存在、能用才放（不建立）；自我檢查不放；在 git 的工作樹裡不放', (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'istock-cc-'))); // Windows 的暫存資料夾可能是短檔名（8.3），檢查資料夾時會展開成長的
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const dir = join(base, 'server');
  assert.equal(compileCacheDir(['--data-dir', dir], options), undefined, '還不存在');
  assert.equal(existsSync(dir), false, '沒有建');
  mkdirSync(dir);
  assert.equal(compileCacheDir(['--data-dir', dir, '--port', '0'], options), join(dir, ...COMPILE_CACHE_DIR));
  assert.equal(compileCacheDir([`--data-dir=${dir}`], options), join(dir, ...COMPILE_CACHE_DIR));
  assert.equal(compileCacheDir(['--self-check', '--data-dir', dir], options), undefined);
  assert.equal(compileCacheDir(['--data-dir', join(REPO, 'apps')], options), undefined, '工作樹裡');
  assert.equal(compileCacheDir(['--data-dir', 'relative'], options), undefined);
});

test('第二次啟動起用存起來的：放在伺服器資料夾的 cache/compile/，主執行緒與儲存的背景執行緒都用', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'istock-cc-run-'));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const dir = join(base, 'server');
  const cache = join(dir, ...COMPILE_CACHE_DIR);
  // 跑測試的環境有 NODE_COMPILE_CACHE 的話拿掉：要測的是伺服器自己開的。
  const childEnv = { ...process.env };
  delete childEnv.NODE_COMPILE_CACHE;
  const run = () => spawnSync(process.execPath, [...NODE_FLAGS, MAIN, '--data-dir', dir, '--port', '0', '--clock', 'fast', '--speed', '60', '--run-for', '1'], { encoding: 'utf8', timeout: 60_000, env: childEnv });
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  assert.equal(existsSync(cache), false, '第一次：資料夾還不存在，不放');
  const second = run();
  assert.equal(second.status, 0, second.stderr);
  const versions = readdirSync(cache);
  assert.equal(versions.length, 1, '一個 Node 版本一個子資料夾');
  const files = readdirSync(join(cache, versions[0]!));
  assert.ok(files.length > 50, `存了主執行緒與背景執行緒載入的程式（${files.length} 個）`);
  // NODE_DEBUG_NATIVE=COMPILE_CACHE 是 Node 印每個檔有沒有用到存起來的除錯輸出（toolchain 固定的版本）：儲存的背景執行緒也用到了。
  childEnv.NODE_DEBUG_NATIVE = 'COMPILE_CACHE';
  const third = run();
  assert.equal(third.status, 0, third.stderr);
  assert.match(third.stderr, /retrieving transpile cache for StrippedTypeScript \S*writer-worker\.ts\.\.\.success/);
  assert.match(third.stderr, /retrieving transpile cache for StrippedTypeScript \S*run\.ts\.\.\.success/);
  assert.equal(readdirSync(join(cache, versions[0]!)).length, files.length, '沒改過的程式不再多存');
});
