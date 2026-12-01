// 第 4 段 4b 第 4 點（4-8）：錄行情的工具只准寫進 repo 的 .local/recordings/ 底下。寫到外面（含經過符號連結、`..`、
// git worktree 開的另一個工作樹）一律拒絕，而且沒有產生任何檔。repo 是測試自己的暫存資料夾（有 .git）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openRecording, recordingPath, RecordingPathError } from '../src/recording/recorder.ts';
import { currentPlatform } from '../src/platform/index.ts';
import { tempDir } from './harness.ts';

const platform = currentPlatform();
const LOCAL = '.local';

/** 目錄的連結：Windows 用目錄連結點（不用管理員權限），其他用符號連結。 */
const linkDir = (target: string, path: string) => symlinkSync(target, path, 'junction');

function fakeRepo(t: { after(fn: () => Promise<void>): void }) {
  const base = tempDir(t);
  const repo = join(base, 'repo');
  mkdirSync(join(repo, '.git'), { recursive: true });
  const outside = join(base, 'outside');
  mkdirSync(outside);
  return { base, repo, outside };
}

/** 資料夾底下所有的檔（遞迴）。 */
const filesUnder = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter((d) => d.isFile()).map((d) => join(d.parentPath, d.name)) : []);

test('4-8 寫在 .local/recordings/ 底下：建好資料夾、開新檔（只有自己讀寫得到），不覆蓋已經有的檔', (t) => {
  const { repo } = fakeRepo(t);
  const rec = openRecording(repo, 'day-1/raw.jsonl', platform);
  rec.write('{"a":1}');
  rec.close();
  // 回傳的是真正的位置（Windows 的暫存資料夾是短檔名 RUNNER~1，真正的位置是長檔名）。
  const file = join(realpathSync.native(repo), LOCAL, 'recordings', 'day-1', 'raw.jsonl');
  assert.equal(rec.path, file);
  assert.equal(readFileSync(file, 'utf8'), '{"a":1}\n');
  if (platform.name === 'linux') {
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(join(repo, LOCAL, 'recordings')).mode & 0o777, 0o700);
  }
  assert.throws(() => openRecording(repo, 'day-1/raw.jsonl', platform), RecordingPathError, '不覆蓋');
  assert.equal(readFileSync(file, 'utf8'), '{"a":1}\n');
});

test('4-8 名稱帶 `..`、絕對路徑、反斜線、空的：拒絕，沒有產生檔', (t) => {
  const { base, repo } = fakeRepo(t);
  for (const name of ['../x.jsonl', '../../x.jsonl', 'a/../../x.jsonl', '..', '.', '', '/tmp/x.jsonl', 'C:/x.jsonl', 'a\\..\\..\\x.jsonl', 'a//b', 'a/./b', '.hidden/../x']) {
    assert.throws(() => openRecording(repo, name, platform), RecordingPathError, JSON.stringify(name));
  }
  assert.deepEqual(filesUnder(base), []);
});

test('4-8 經過符號連結（.local、recordings、中間的資料夾、檔本身）：拒絕，連結指到的地方沒有產生檔', (t) => {
  const { base, repo, outside } = fakeRepo(t);
  // .local 是連結。
  linkDir(outside, join(repo, LOCAL));
  assert.throws(() => openRecording(repo, 'x.jsonl', platform), RecordingPathError);
  assert.deepEqual(filesUnder(outside), []);

  const { repo: repo2, outside: outside2 } = fakeRepo(t);
  mkdirSync(join(repo2, LOCAL));
  linkDir(outside2, join(repo2, LOCAL, 'recordings'));
  assert.throws(() => openRecording(repo2, 'x.jsonl', platform), RecordingPathError, 'recordings 是連結');
  assert.deepEqual(filesUnder(outside2), []);

  const { repo: repo3, outside: outside3 } = fakeRepo(t);
  mkdirSync(join(repo3, LOCAL, 'recordings'), { recursive: true });
  linkDir(outside3, join(repo3, LOCAL, 'recordings', 'day'));
  assert.throws(() => openRecording(repo3, 'day/x.jsonl', platform), RecordingPathError, '中間的資料夾是連結');
  assert.deepEqual(filesUnder(outside3), []);

  // 檔本身是連結（指到外面還不存在的檔）：開檔不跟著連結走。
  const { repo: repo4, outside: outside4 } = fakeRepo(t);
  mkdirSync(join(repo4, LOCAL, 'recordings'), { recursive: true });
  try {
    symlinkSync(join(outside4, 'target.jsonl'), join(repo4, LOCAL, 'recordings', 'x.jsonl'), 'file');
  } catch (error) {
    if (platform.name === 'windows' && (error as NodeJS.ErrnoException).code === 'EPERM') { t.diagnostic('Windows 沒有建檔案符號連結的權限：這一種略過'); return; }
    throw error;
  }
  assert.throws(() => openRecording(repo4, 'x.jsonl', platform), RecordingPathError, '檔本身是連結');
  assert.deepEqual(filesUnder(outside4), []);
  void base;
});

test('4-8 recordings 底下是另一個工作樹（git worktree 開的，.git 是檔）：拒絕，沒有產生檔', (t) => {
  const { base, repo } = fakeRepo(t);
  const tree = join(repo, LOCAL, 'recordings', 'wt');
  mkdirSync(join(tree, 'deep'), { recursive: true });
  writeFileSync(join(tree, '.git'), 'gitdir: ../../../.git/worktrees/wt\n');
  assert.throws(() => openRecording(repo, 'wt/x.jsonl', platform), RecordingPathError);
  assert.throws(() => openRecording(repo, 'wt/deep/x.jsonl', platform), RecordingPathError);
  // recordings 本身有 .git 也一樣。
  const { repo: repo2 } = fakeRepo(t);
  mkdirSync(join(repo2, LOCAL, 'recordings', '.git'), { recursive: true });
  assert.throws(() => recordingPath(repo2, 'x.jsonl', platform), RecordingPathError);
  // .local 本身是另一個 repo（資料夾）或工作樹（檔）也一樣（R1-S9）。
  const { repo: repo3 } = fakeRepo(t);
  mkdirSync(join(repo3, LOCAL, '.git'), { recursive: true });
  assert.throws(() => openRecording(repo3, 'x.jsonl', platform), RecordingPathError, '.local/.git 是資料夾');
  const { repo: repo4 } = fakeRepo(t);
  mkdirSync(join(repo4, LOCAL), { recursive: true });
  writeFileSync(join(repo4, LOCAL, '.git'), 'gitdir: ../.git/worktrees/local\n');
  assert.throws(() => openRecording(repo4, 'day/x.jsonl', platform), RecordingPathError, '.local/.git 是檔');
  assert.deepEqual(filesUnder(base).filter((f) => !f.endsWith('.git')), []);
});
