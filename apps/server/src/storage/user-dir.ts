// 使用者指定的、伺服器要寫檔進去的資料夾（docs/tasks/minute-kbars.md 3.8 的同步、docs/tasks/accounting.md 3.5 的匯出）：要已經存在、
// 是絕對路徑、寫得進去，而且不在任何 git 的工作樹裡。經過符號連結、目錄連結點的，先換成真正的位置再判斷（和伺服器的資料夾同一個做法：data-dir.ts）。
// 原因裡不放路徑（log 與管理通道都會看到）。
import { lstatSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, sep } from 'node:path';
import { realish, workTreeRoots } from './data-dir.ts';

const PROBE = /^\.istock-write-test-\d+$/;

/**
 * 刪一個檔或連結本身；本來就不在不算錯。不用 rmSync：Node 23～24 在 Windows 上用 rmSync 刪中文等非 ASCII 路徑的檔，
 * 整個程式會直接當掉、不丟錯誤（nodejs/node#56049）。
 */
export function removeFile(path: string): void {
  try { unlinkSync(path); } catch (error) { if ((error as { code?: unknown }).code !== 'ENOENT') throw error; }
}

const codeOf = (error: unknown) => (error instanceof Error && 'code' in error ? String((error as { code: unknown }).code) : 'unknown');
export const isFile = (path: string) => { try { return lstatSync(path).isFile(); } catch { return false; } };

/** 資料夾能不能用：能用回傳真正的位置，不能用回傳原因（不含路徑）。what 是要放進去的東西，寫在原因裡。 */
export function checkUserDir(dir: string, what: string): { ok: true; dir: string } | { ok: false; reason: string } {
  if (!isAbsolute(dir)) return { ok: false, reason: '要寫完整的路徑（例如 D:\\資料夾）' };
  let real: string;
  try { real = realish(dir); } catch (error) { return { ok: false, reason: `讀不到資料夾的真正位置（${codeOf(error)}）` }; }
  let st;
  try { st = statSync(real); } catch { return { ok: false, reason: '資料夾不存在：先建好' }; }
  if (!st.isDirectory()) return { ok: false, reason: '這不是資料夾' };
  if (workTreeRoots(real).length) return { ok: false, reason: `這個資料夾在 git 的工作樹裡：${what}不能放進 repo，換一個資料夾` };
  // 之前沒刪成的測試檔（伺服器在這一步被中斷時留下的）順手清掉；清不掉不影響。
  try { for (const entry of readdirSync(real)) if (PROBE.test(entry) && isFile(join(real, entry))) removeFile(join(real, entry)); } catch { /* 下面再判斷 */ }
  const probe = join(real, `.istock-write-test-${process.pid}`);
  try { removeFile(probe); writeFileSync(probe, '', { flag: 'wx' }); removeFile(probe); } catch { return { ok: false, reason: '服務的帳號寫不進去：先照說明給寫入權限' }; }
  return { ok: true, dir: real };
}

/** 💡 認得出是雲端硬碟同步的資料夾：看真正的位置裡有沒有這幾種名稱的一層（OneDrive 會把桌面、文件整個搬進去）。 */
const CLOUD = /^(onedrive( - .+)?|(.+ )?dropbox( \(.+\))?|google ?(drive|雲端硬碟)|(my|shared) drives?|(我的|共用)雲端硬碟|icloud ?drive|com~apple~clouddocs|cloudstorage|box( sync)?|synologydrive|nextcloud|mega|pcloud ?drive)$/i;
export const cloudSynced = (real: string): boolean => real.split(sep).some((name) => CLOUD.test(name));
