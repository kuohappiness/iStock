// 伺服器省記憶體的設定（記憶體那一串，docs/tasks/results/server-memory.md）：新生代上限的參數、轉好的程式存起來重用。
// 逐筆保留區只留裝置訂過的那幾條，測在 bus.test.ts。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkActiveCompileCache, COMPILE_CACHE_DIR, compileCacheDir } from '../src/compile-cache.ts';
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
  assert.match(memorySettingsText(['--max-semi-space-size=4'], '/x/v26'), /^新生代上限 4 MB｜轉好的程式存起來重用$/);
  assert.match(memorySettingsText([], undefined), /新生代沒有設上限.*-Update/);
  assert.match(memorySettingsText([], undefined), /轉好的程式沒有存起來/);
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

test('存的資料夾路上有連結、或不是資料夾：不放（獨立查核第 1 點）', (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'istock-cc-link-')));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const dir = join(base, 'server');
  const elsewhere = join(base, 'elsewhere');
  mkdirSync(dir);
  mkdirSync(elsewhere);
  const cache = join(dir, ...COMPILE_CACHE_DIR);
  // Windows 用目錄連結點（不用系統管理員）；lstat 一樣當成符號連結。
  symlinkSync(elsewhere, join(dir, 'cache'), 'junction');
  assert.equal(compileCacheDir(['--data-dir', dir], options), undefined, 'cache 是連結');
  rmSync(join(dir, 'cache'));
  mkdirSync(join(dir, 'cache'));
  symlinkSync(elsewhere, cache, 'junction');
  assert.equal(compileCacheDir(['--data-dir', dir], options), undefined, 'cache/compile 是連結');
  rmSync(cache);
  writeFileSync(cache, '');
  assert.equal(compileCacheDir(['--data-dir', dir], options), undefined, 'cache/compile 是檔案');
  rmSync(cache);
  assert.equal(compileCacheDir(['--data-dir', dir], options), cache, 'cache/compile 還不存在：Node 自己建');
  mkdirSync(cache);
  assert.equal(compileCacheDir(['--data-dir', dir], options), cache);

  // Node 已經開了的（服務設定的環境變數）：要是這個資料夾底下的版本資料夾、不是連結。
  const version = join(cache, 'v0-test');
  assert.equal(checkActiveCompileCache(['--data-dir', dir], undefined, options), undefined, '沒開');
  mkdirSync(version);
  assert.equal(checkActiveCompileCache(['--data-dir', dir], version, options), undefined, '對得上');
  assert.match(checkActiveCompileCache(['--data-dir', dir], join(elsewhere, 'v0-test'), options) ?? '', /不啟動.*-Update/, '別的資料夾');
  assert.equal(checkActiveCompileCache(['--self-check', '--data-dir', dir], version, options), undefined, '自我檢查帶著對的也放行（第二輪 8）');
  assert.match(checkActiveCompileCache(['--data-dir', dir], join(dir, 'other', 'compile', 'v0-test'), options) ?? '', /不啟動/, '名字不是 cache');
  // Node 實際的路徑經過連結、真正的位置剛好是對的（第二輪 4）：看的是實際的路徑本身，不放。
  const viaCache = join(base, 'via-data');
  mkdirSync(join(viaCache, 'cache'), { recursive: true });
  symlinkSync(cache, join(viaCache, 'cache', 'compile'), 'junction');
  assert.match(checkActiveCompileCache(['--data-dir', dir], join(viaCache, 'cache', 'compile', 'v0-test'), options) ?? '', /不啟動/, '路上的 compile 是連結');
  // 裡面有連結（第二輪 1）：Node 開的與伺服器自己開的都不用。
  symlinkSync(elsewhere, join(version, 'inner'), 'junction');
  assert.match(checkActiveCompileCache(['--data-dir', dir], version, options) ?? '', /不啟動/, '版本資料夾裡有連結');
  assert.equal(compileCacheDir(['--data-dir', dir], options), undefined, 'compile 裡面有連結：自己也不開');
  rmSync(join(version, 'inner'));
  assert.equal(compileCacheDir(['--data-dir', dir], options), cache);
  symlinkSync(elsewhere, join(cache, 'v1-other'), 'junction');
  assert.match(checkActiveCompileCache(['--data-dir', dir], version, options) ?? '', /不啟動/, '別的版本資料夾是連結（第三輪 3）');
  rmSync(join(cache, 'v1-other'));
  rmSync(version, { recursive: true });
  symlinkSync(elsewhere, version, 'junction');
  assert.match(checkActiveCompileCache(['--data-dir', dir], version, options) ?? '', /不啟動/, '版本資料夾是連結');
  assert.equal(compileCacheDir(['--data-dir', dir], options), undefined, '版本資料夾是連結：自己也不開');
});

test('服務設定的環境變數指到別的資料夾：不啟動、說原因（exit 1）', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'istock-cc-env-'));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const dir = join(base, 'server');
  mkdirSync(dir);
  const childEnv = { ...process.env };
  childEnv.NODE_COMPILE_CACHE = join(base, 'elsewhere');
  const result = spawnSync(process.execPath, [MAIN, '--data-dir', dir, '--port', '0', '--clock', 'fast', '--speed', '60', '--run-for', '1'], { encoding: 'utf8', timeout: 60_000, env: childEnv });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /轉好的程式存的資料夾.*不啟動/);
  // 指到伺服器資料夾的 cache/compile：照常啟動。
  childEnv.NODE_COMPILE_CACHE = join(dir, ...COMPILE_CACHE_DIR);
  const ok = spawnSync(process.execPath, [MAIN, '--data-dir', dir, '--port', '0', '--clock', 'fast', '--speed', '60', '--run-for', '1'], { encoding: 'utf8', timeout: 60_000, env: childEnv });
  assert.equal(ok.status, 0, ok.stderr);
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
  assert.match(third.stderr, /retrieving transpile cache for StrippedTypeScript \S*reader-worker\.ts\.\.\.success/);
  assert.match(third.stderr, /retrieving transpile cache for StrippedTypeScript \S*run\.ts\.\.\.success/);
  assert.equal(readdirSync(join(cache, versions[0]!)).length, files.length, '沒改過的程式不再多存');
});
