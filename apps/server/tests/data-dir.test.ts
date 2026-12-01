// 3-11 資料夾設在 git 的工作樹裡（.local/ 以外）時拒絕啟動並說原因（docs/tasks/skeleton.md 3a 第 6 點）。
// 經過符號連結、`..`、`git worktree` 開的工作樹也一樣；Windows 的執行機再加大小寫不同與目錄連結點。都用自己的暫存資料夾。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkDataDir, prepareDataDir } from '../src/storage/data-dir.ts';
import { currentPlatform, linux, windows } from '../src/platform/index.ts';

const platform = currentPlatform();
const isWindows = process.platform === 'win32';

function git(cwd: string, ...args: string[]) {
  const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
}

function tempDir(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'istock-datadir-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** 一個暫存的 git 工作樹：repo/ 是工作樹，outside/ 在工作樹外面。 */
function fixture(t: { after(fn: () => void): void }) {
  const base = realpathSync.native(tempDir(t));
  const repo = join(base, 'repo');
  const outside = join(base, 'outside');
  mkdirSync(repo, { recursive: true });
  mkdirSync(outside, { recursive: true });
  git(repo, 'init', '-q');
  return { base, repo, outside };
}

const rejected = (result: ReturnType<typeof checkDataDir>) => {
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.reason, /git 的工作樹裡/);
};

test('3-11 工作樹裡（.local/ 以外）拒絕並說原因；.local/ 底下與工作樹外面可以', (t) => {
  const { repo, outside } = fixture(t);
  rejected(checkDataDir(join(repo, 'data'), platform));
  rejected(checkDataDir(repo, platform));
  rejected(checkDataDir(join(repo, 'a', 'b', 'not-yet'), platform));
  assert.equal(checkDataDir(join(repo, '.local', 'server'), platform).ok, true);
  assert.equal(checkDataDir(join(outside, 'istock'), platform).ok, true);
  // .local 這個名字只有在工作樹的根才算：子資料夾裡的 .local 不算。
  rejected(checkDataDir(join(repo, 'apps', '.local', 'x'), platform));
});

test('3-11 經過 `..` 與符號連結走進工作樹也拒絕；說原因時不帶路徑', (t) => {
  const { repo, outside } = fixture(t);
  rejected(checkDataDir(join(outside, '..', 'repo', 'data'), platform));
  const link = join(outside, 'link');
  symlinkSync(repo, link, isWindows ? 'junction' : 'dir');
  const result = checkDataDir(join(link, 'data'), platform);
  rejected(result);
  if (!result.ok) assert.ok(!result.reason.includes(outside) && !result.reason.includes(repo), '訊息不帶路徑');
  // .local/ 底下的符號連結指回工作樹的其他地方：照連到的地方算。
  mkdirSync(join(repo, '.local'), { recursive: true });
  mkdirSync(join(repo, 'apps'), { recursive: true });
  const back = join(repo, '.local', 'back');
  symlinkSync(join(repo, 'apps'), back, isWindows ? 'junction' : 'dir');
  rejected(checkDataDir(join(back, 'data'), platform));
});

test('3-11 git worktree 開的工作樹（.git 是檔）也拒絕', (t) => {
  const { base, repo } = fixture(t);
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'x');
  const other = join(base, 'other-tree');
  git(repo, 'worktree', 'add', '-q', other);
  rejected(checkDataDir(join(other, 'data'), platform));
  assert.equal(checkDataDir(join(other, '.local', 'data'), platform).ok, true);
});

test('3-11 相對路徑拒絕；prepareDataDir 建好資料夾，設定改到工作樹裡時不建', (t) => {
  const { repo, outside } = fixture(t);
  assert.equal(checkDataDir('relative/dir', platform).ok, false);
  const good = prepareDataDir({ configured: join(outside, 'istock', 'data'), env: {}, home: outside, platform });
  assert.equal(good.ok, true);
  const bad = prepareDataDir({ configured: join(repo, 'data'), env: {}, home: outside, platform });
  rejected(bad);
});

test('預設的資料夾：Windows 是 %LOCALAPPDATA%\\iStock，Linux 是 $XDG_DATA_HOME/istock（沒設時 ~/.local/share/istock）', () => {
  assert.equal(windows.defaultDataDir({ LOCALAPPDATA: 'C:\\Users\\<使用者>\\AppData\\Local' }, 'C:\\Users\\<使用者>'), 'C:\\Users\\<使用者>\\AppData\\Local\\iStock');
  assert.throws(() => windows.defaultDataDir({}, 'C:\\Users\\<使用者>'));
  assert.equal(linux.defaultDataDir({ XDG_DATA_HOME: '/data/xdg' }, '/home/<使用者>'), '/data/xdg/istock');
  assert.equal(linux.defaultDataDir({}, '/home/<使用者>'), '/home/<使用者>/.local/share/istock');
  assert.equal(linux.defaultDataDir({ XDG_DATA_HOME: 'relative' }, '/home/<使用者>'), '/home/<使用者>/.local/share/istock');
  assert.equal(windows.pathKey('C:\\A\\b'), windows.pathKey('c:\\a\\B'));
  assert.notEqual(linux.pathKey('/A/b'), linux.pathKey('/a/b'));
});

test('3-11（Windows）大小寫不同的寫法與目錄連結點也拒絕', { skip: !isWindows && '只在 Windows 的執行機上跑' }, (t) => {
  const { repo, outside } = fixture(t);
  rejected(checkDataDir(join(repo.toUpperCase(), 'data'), platform));
  rejected(checkDataDir(join(repo.toLowerCase(), 'data'), platform));
  assert.equal(checkDataDir(join(repo.toUpperCase(), '.LOCAL', 'data'), platform).ok, true);
  const junction = join(outside, 'junction');
  symlinkSync(repo, junction, 'junction');
  rejected(checkDataDir(join(junction, 'data'), platform));
});
