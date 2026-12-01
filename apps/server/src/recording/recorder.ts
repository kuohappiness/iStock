// 錄行情的工具只准寫進 repo 的 `.local/recordings/` 底下（docs/tasks/skeleton.md 4b 第 4 點；backlog 技術債「錄下來的行情只能寫進 .local/」；
// D-002 第 7 點 C 批）。不然真的行情可能被寫進 repo 的工作樹、跟著提交出去。第 8 段用服務帳號跑時，這個資料夾由伺服器建立、
// 權限只有服務帳號、SYSTEM 與 Administrators（platform 的 preparePrivateDir）。
// 拒絕（不產生任何檔）：
// - 名稱不是一段段的英數字、點、底線、連字號（含 `..`、絕對路徑、反斜線）。
// - `.local` 或 `recordings` 是符號連結（或目錄連結點），或真正的位置不在 repo 的 `.local/recordings/`。
// - 從 recordings/ 往下的任何一層是符號連結；`.local`、recordings/ 或往下的任何一層有 `.git`（另一個工作樹或 repo，例如 `git worktree add` 開在這裡：檔可能被那邊提交）。
// - 檔已經存在（不覆蓋），或檔本身是符號連結。
import { closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, realpathSync, writeSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import type { Platform } from '../platform/index.ts';

export class RecordingPathError extends Error {
  readonly code = 'RECORDING_PATH';
  constructor(reason: string) {
    super(`錄行情只能寫進 repo 的 .local/recordings/：${reason}`);
    this.name = 'RecordingPathError';
  }
}

const SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/;

/** 檢查並回傳要寫的完整路徑（資料夾照需要建立）。 */
export function recordingPath(repoRoot: string, name: string, platform: Platform): string {
  const parts = name.split('/');
  if (!name || name.includes('\\') || parts.some((p) => !SEGMENT.test(p) || p === '..' || p === '.')) throw new RecordingPathError('名稱只能是一段段的英數字、點、底線、連字號');
  const repo = realpathSync.native(resolve(repoRoot));
  const local = join(repo, '.local');
  const root = join(local, 'recordings');
  for (const dir of [local, root]) {
    if (existsSync(dir)) {
      if (lstatSync(dir).isSymbolicLink() || !lstatSync(dir).isDirectory()) throw new RecordingPathError('.local 或 recordings 是連結');
    } else {
      mkdirSync(dir);
      if (dir === root) platform.preparePrivateDir(root);
    }
  }
  if (platform.pathKey(realpathSync.native(root)) !== platform.pathKey(root)) throw new RecordingPathError('資料夾的真正位置不在 repo 裡');
  let current = root;
  for (const part of parts.slice(0, -1)) {
    current = join(current, part);
    if (existsSync(current)) {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new RecordingPathError('路徑經過連結');
    } else {
      mkdirSync(current);
    }
  }
  // .local 本身、recordings/ 與往下的每一層都不能有 .git（另一個工作樹或 repo：R1-S9）。
  for (let dir = current; ; dir = resolve(dir, '..')) {
    if (existsSync(join(dir, '.git'))) throw new RecordingPathError('路徑在另一個 git 工作樹裡');
    if (platform.pathKey(dir) === platform.pathKey(local)) break;
  }
  const file = join(current, parts.at(-1)!);
  const rel = relative(root, file);
  if (rel.startsWith('..') || rel.includes(`..${sep}`)) throw new RecordingPathError('路徑跑到資料夾外面');
  return file;
}

export interface Recording {
  readonly path: string;
  write(line: string): void;
  close(): void;
}

/** 開一個新的錄行情的檔（不覆蓋、不跟著連結走），一行一筆。 */
export function openRecording(repoRoot: string, name: string, platform: Platform): Recording {
  const path = recordingPath(repoRoot, name, platform);
  // 已經有東西（含指到不存在的地方的連結：existsSync 看不到它）就拒絕。Windows 沒有 O_NOFOLLOW，靠這一道擋。
  if (lstatSync(path, { throwIfNoEntry: false })) throw new RecordingPathError('檔已經存在或是連結');
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(path, flags, 0o600);
  } catch (error) {
    throw new RecordingPathError(`開不了檔（${(error as NodeJS.ErrnoException).code ?? '不明的錯誤'}）`);
  }
  platform.restrictFile(path);
  return {
    path,
    write(line) { writeSync(fd, `${line}\n`); },
    close() { closeSync(fd); },
  };
}
