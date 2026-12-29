// 伺服器的資料夾（docs/tasks/skeleton.md 3a 第 6 點）：market.sqlite、userdata.sqlite 與 logs/ 都放在這裡。
// 預設的位置由平台決定（platform/）；可以用設定改，但改到 git 的工作樹裡（.local/ 以外）就拒絕啟動：
// 資料不能有機會被 git add 進公開的 repo（AGENTS.md〈底線〉）。經過符號連結、目錄連結點、`..`、`git worktree` 開的
// 工作樹，與 Windows 上大小寫不同的寫法，都先換成真正的路徑再判斷。訊息不帶路徑（路徑可能有使用者名稱）。
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import type { Platform } from '../platform/index.ts';

export type DataDirResult = { ok: true; dir: string } | { ok: false; reason: string };

/** 路徑的真正位置：存在的最深那一層換成真正的路徑（解開符號連結與目錄連結點），還不存在的部分照原樣接上。 */
export function realish(path: string): string {
  let current = resolve(path);
  const rest: string[] = [];
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    rest.unshift(basename(current));
    current = parent;
  }
  return join(realpathSync.native(current), ...rest);
}

/** child 是不是 parent 自己或在它底下（兩個都要是真正的位置）。 */
export const inside = (platform: Pick<Platform, 'pathKey'>, child: string, parent: string) => {
  const c = platform.pathKey(child);
  const p = platform.pathKey(parent);
  return c === p || c.startsWith(p.endsWith(sep) ? p : p + sep);
};

/** 往上找每一層有沒有 .git（資料夾，或 git worktree 留下的檔）：有的話，那一層就是工作樹的根。 */
export function workTreeRoots(path: string): string[] {
  const roots: string[] = [];
  for (let current = path; ; current = dirname(current)) {
    if (existsSync(join(current, '.git'))) roots.push(current);
    if (dirname(current) === current) break;
  }
  return roots;
}

/** 檢查一個資料夾能不能放伺服器的資料（不建立資料夾）。 */
export function checkDataDir(dir: string, platform: Platform): DataDirResult {
  if (!isAbsolute(dir)) return { ok: false, reason: '資料夾要寫完整的路徑' };
  let real: string;
  try {
    real = realish(dir);
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return { ok: false, reason: `讀不到資料夾的真正位置（${typeof code === 'string' ? code : '不明的錯誤'}）` };
  }
  for (const root of workTreeRoots(real)) {
    if (!inside(platform, real, join(root, '.local'))) {
      return { ok: false, reason: '資料夾在 git 的工作樹裡（.local/ 以外）：資料可能被提交進 repo。改到工作樹以外，或工作樹的 .local/ 底下' };
    }
  }
  return { ok: true, dir: real };
}

/**
 * 決定資料夾並建立它：設定有寫就用設定的，沒有就用平台的預設位置。建好之後再檢查一次（建的時候可能經過別人放的連結）。
 */
export function prepareDataDir(options: { configured?: string | undefined; env: Readonly<Record<string, string | undefined>>; home: string; platform: Platform }): DataDirResult {
  let dir: string;
  try {
    dir = options.configured ?? options.platform.defaultDataDir(options.env, options.home);
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : '找不到預設的資料夾' };
  }
  const first = checkDataDir(dir, options.platform);
  if (!first.ok) return first;
  try {
    mkdirSync(first.dir, { recursive: true });
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return { ok: false, reason: `建不了資料夾（${typeof code === 'string' ? code : '不明的錯誤'}）` };
  }
  return checkDataDir(first.dir, options.platform);
}

/**
 * istock-admin 用的資料夾：伺服器用服務帳號跑時，使用者自己的帳號讀不到它的資料夾（EPERM），拿不到那一層的真正位置，
 * 就用上一層的真正位置接上資料夾的名稱（6b）。istock-admin 不在裡面寫東西，不必看工作樹；管道的名稱照這個位置算，
 * 和伺服器算的不一樣時只是連不上。
 */
export function checkAdminDataDir(dir: string, platform: Platform): DataDirResult {
  const checked = checkDataDir(dir, platform);
  if (checked.ok || !isAbsolute(dir)) return checked;
  try {
    realish(dir);
    return checked;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code !== 'EPERM' && code !== 'EACCES') return checked;
    try {
      const full = resolve(dir);
      return { ok: true, dir: join(realish(dirname(full)), basename(full)) };
    } catch {
      return checked;
    }
  }
}
