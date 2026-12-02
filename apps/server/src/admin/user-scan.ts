// check-secrets 在使用者的帳號那邊掃的位置（docs/tasks/skeleton.md 8-2）：repo 的工作樹、PowerShell 的指令歷史檔、
// 所有程序的命令列。比對用伺服器給的加鹽雜湊（secret-scan.ts 的 hashedMatcher），金鑰不在這個程序裡。
// 印出來的只有個數（istock-admin），路徑與內容都不印。
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { MeasurePlatform } from '../platform/index.ts';
import { countIn, scanPaths } from './secret-scan.ts';
import type { Matcher, ScanResult } from './secret-scan.ts';

/** 工作樹裡不掃的：.git（物件是壓縮過的，掃了也找不到）、套件、錄行情的資料夾（只有服務的帳號讀得到，由服務那邊掃）。 */
const SKIP = new Set(['.git', 'node_modules']);

export interface UserScanResult extends ScanResult {
  /** 讀了幾個程序的命令列。 */
  processes: number;
}

export async function scanUserSide(repoRoot: string, match: Matcher, platform: Pick<MeasurePlatform, 'historyDirs' | 'commandLines'>): Promise<UserScanResult> {
  const recordings = join(repoRoot, '.local', 'recordings');
  const files = scanPaths(
    [repoRoot, ...platform.historyDirs().filter((d) => existsSync(d))],
    match,
    (path) => path === recordings || SKIP.has(path.split(/[\\/]/).at(-1) ?? ''),
  );
  const lines = await platform.commandLines();
  if (lines === undefined) return { ...files, unread: files.unread + 1, processes: 0 };
  let found = files.found;
  for (const line of lines) found += countIn(line, match);
  return { ...files, found, processes: lines.filter((l) => l.trim()).length };
}
