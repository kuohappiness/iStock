// K 棒資料模組同步到使用者指定的資料夾（docs/tasks/minute-kbars.md 3.8）：每次上傳之前，manifest 裡的每一個檔先複製一份過去，
// 兩邊的檔名、sha256 與 manifest.json 一樣。
// - 資料夾要已經存在、是絕對路徑、寫得進去，而且不在任何 git 的工作樹裡（真的行情絕對不能進 repo）。
// - 先寫暫存檔、算過 sha256 對了才改名；最後換上 manifest.json。我們出的檔（kbars- 開頭、.sqlite 結尾）不在 manifest 裡的刪掉，其他的檔不碰。
// - 錯誤訊息裡不放路徑（log 與管理通道都會看到）。
import { createHash } from 'node:crypto';
import { copyFileSync, createReadStream, existsSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

export async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

export class MirrorError extends Error {}

/** 我們出的資料檔與暫存檔的名字。 */
const OURS = /^kbars-[A-Za-z0-9._-]+\.sqlite$/;
const OUR_TMP = /^\.kbars-[A-Za-z0-9._-]+\.sqlite\.tmp$/;

/** 資料夾能不能用；不能用回傳原因（不含路徑）。 */
export function checkMirrorDir(dir: string): string | undefined {
  if (!isAbsolute(dir)) return '要寫完整的路徑（例如 D:\\資料夾）';
  const full = resolve(dir);
  let st;
  try { st = statSync(full); } catch { return '資料夾不存在：先建好'; }
  if (!st.isDirectory()) return '這不是資料夾';
  for (let p = full; ; p = dirname(p)) {
    if (existsSync(join(p, '.git'))) return '這個資料夾在 git 的工作樹裡：真的行情不能放進 repo，換一個資料夾';
    if (dirname(p) === p) break;
  }
  const probe = join(full, `.istock-write-test-${process.pid}`);
  try { writeFileSync(probe, ''); rmSync(probe, { force: true }); } catch { return '服務的帳號寫不進去：先照說明給寫入權限'; }
  return undefined;
}

export interface MirrorFile { name: string; sha256: string; bytes: number }

/**
 * 把 src 裡的這些檔同步到 dest，最後寫 manifest.json。known 是上一次確認過的「檔名 → sha256」（省得每次重算幾百 MB 的雜湊），
 * 回傳新的 known。
 */
export async function mirrorFiles(input: { src: string; dest: string; files: readonly MirrorFile[]; manifestJson: string; known: Readonly<Record<string, string>>; stopping?: () => boolean }): Promise<{ copied: number; removed: number; known: Record<string, string> }> {
  const why = checkMirrorDir(input.dest);
  if (why) throw new MirrorError(why);
  const known: Record<string, string> = {};
  let copied = 0;
  for (const f of input.files) {
    if (input.stopping?.()) throw new MirrorError('伺服器要關了');
    if (!OURS.test(f.name)) throw new MirrorError('manifest 裡有不認得的檔名');
    const target = join(input.dest, f.name);
    let size = -1;
    try { size = statSync(target).size; } catch { /* 還沒有 */ }
    if (size === f.bytes && (input.known[f.name] === f.sha256 || (await sha256File(target)) === f.sha256)) { known[f.name] = f.sha256; continue; }
    const source = join(input.src, f.name);
    if (!existsSync(source)) throw new MirrorError(`找不到要同步的檔 ${f.name}`);
    const tmp = join(input.dest, `.${f.name}.tmp`);
    try {
      copyFileSync(source, tmp);
      if ((await sha256File(tmp)) !== f.sha256) throw new MirrorError(`複製過去的 ${f.name} 雜湊不對`);
      renameSync(tmp, target);
    } catch (error) {
      rmSync(tmp, { force: true });
      if (error instanceof MirrorError) throw error;
      throw new MirrorError(`複製 ${f.name} 失敗（${error instanceof Error && 'code' in error ? String((error as { code: unknown }).code) : 'unknown'}）`);
    }
    known[f.name] = f.sha256;
    copied++;
  }
  const manifest = join(input.dest, 'manifest.json');
  writeFileSync(`${manifest}.tmp`, input.manifestJson);
  renameSync(`${manifest}.tmp`, manifest);
  const names = new Set(input.files.map((f) => f.name));
  let removed = 0;
  for (const entry of readdirSync(input.dest)) {
    if ((OURS.test(entry) && !names.has(entry)) || OUR_TMP.test(entry)) { rmSync(join(input.dest, entry), { force: true }); removed++; }
  }
  return { copied, removed, known };
}
