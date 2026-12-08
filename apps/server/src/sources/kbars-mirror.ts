// K 棒資料模組同步到使用者指定的資料夾（docs/tasks/minute-kbars.md 3.8）：每次上傳之前，manifest 裡的每一個檔先複製一份過去，
// 兩邊的檔名、sha256 與 manifest.json 一樣。
// - 資料夾要已經存在、是絕對路徑、寫得進去，而且不在任何 git 的工作樹裡（真的行情絕對不能進 repo）。經過符號連結、目錄連結點的，
//   先換成真正的位置再判斷（和伺服器的資料夾同一個做法：storage/data-dir.ts），之後也寫到真正的位置。
// - 先寫暫存檔（先刪掉同名的舊暫存檔或連結，再用「不存在才建」的方式建）、算過 sha256 對了才改名；最後換上 manifest.json。
// - 只刪這台伺服器上次同步到這個資料夾、現在不在 manifest 裡的檔（known）：第一次同步到一個資料夾不刪任何資料檔（重裝、換資料夾時，
//   原本就在裡面的檔不會被當成多的刪掉）。其他的檔與資料夾不碰。
// - 有一個檔失敗（被別的程式開著、磁碟滿）照樣做其他的檔，但 manifest 與舊檔先不動，回報失敗，下一次再補。
// - 錯誤訊息裡不放路徑（log 與管理通道都會看到）。
// - 刪檔不用 rmSync：Node 23～24 在 Windows 上用 rmSync 刪中文等非 ASCII 路徑的檔，整個程式會直接當掉、不丟錯誤
//   （nodejs/node#56049）。使用者選的資料夾可能是任何文字，一律用 removeFile（unlinkSync）。
import { createHash } from 'node:crypto';
import { copyFile } from 'node:fs/promises';
import { constants, createReadStream, existsSync, lstatSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { realish, workTreeRoots } from '../storage/data-dir.ts';

export async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

export class MirrorError extends Error {}

/** 我們出的資料檔與暫存檔的名字。 */
const OURS = /^kbars-[A-Za-z0-9._-]+\.sqlite$/;
const OUR_TMP = /^\.kbars-[A-Za-z0-9._-]+\.sqlite\.tmp$/;
const MANIFEST_TMP = '.manifest.json.tmp';

const PROBE = /^\.istock-write-test-\d+$/;

/** 刪一個檔或連結本身；本來就不在不算錯。不用 rmSync（見檔頭）。 */
export function removeFile(path: string): void {
  try { unlinkSync(path); } catch (error) { if ((error as { code?: unknown }).code !== 'ENOENT') throw error; }
}

const codeOf = (error: unknown) => (error instanceof Error && 'code' in error ? String((error as { code: unknown }).code) : 'unknown');
const isFile = (path: string) => { try { return lstatSync(path).isFile(); } catch { return false; } };

/** 資料夾能不能用：能用回傳真正的位置，不能用回傳原因（不含路徑）。 */
export function checkMirrorDir(dir: string): { ok: true; dir: string } | { ok: false; reason: string } {
  if (!isAbsolute(dir)) return { ok: false, reason: '要寫完整的路徑（例如 D:\\資料夾）' };
  let real: string;
  try { real = realish(dir); } catch (error) { return { ok: false, reason: `讀不到資料夾的真正位置（${codeOf(error)}）` }; }
  let st;
  try { st = statSync(real); } catch { return { ok: false, reason: '資料夾不存在：先建好' }; }
  if (!st.isDirectory()) return { ok: false, reason: '這不是資料夾' };
  if (workTreeRoots(real).length) return { ok: false, reason: '這個資料夾在 git 的工作樹裡：真的行情不能放進 repo，換一個資料夾' };
  // 之前沒刪成的測試檔（伺服器在這一步被中斷時留下的）順手清掉；清不掉不影響。
  try { for (const entry of readdirSync(real)) if (PROBE.test(entry) && isFile(join(real, entry))) removeFile(join(real, entry)); } catch { /* 下面再判斷 */ }
  const probe = join(real, `.istock-write-test-${process.pid}`);
  try { removeFile(probe); writeFileSync(probe, '', { flag: 'wx' }); removeFile(probe); } catch { return { ok: false, reason: '服務的帳號寫不進去：先照說明給寫入權限' }; }
  return { ok: true, dir: real };
}

export interface MirrorFile { name: string; sha256: string; bytes: number }

export interface MirrorResult {
  copied: number;
  removed: number;
  /** 這次確認過的「檔名 → sha256」（下一次省得重算雜湊，也是下一次可以刪的檔）。 */
  known: Record<string, string>;
  /** 沒同步成功的檔的原因（有的話 manifest 與舊檔沒動）。 */
  failed: string[];
}

/**
 * 把 src 裡的這些檔同步到 dest，最後寫 manifest.json。known 是上一次同步到同一個資料夾確認過的「檔名 → sha256」
 * （省得每次重算幾百 MB 的雜湊；不在這次 manifest 裡的，就是要刪的舊檔）。
 */
export async function mirrorFiles(input: {
  src: string; dest: string; files: readonly MirrorFile[]; manifestJson: string; known: Readonly<Record<string, string>>; stopping?: () => boolean;
  /** 這些就算不在 manifest 裡也不刪。 */
  keep?: (name: string) => boolean;
}): Promise<MirrorResult> {
  const checked = checkMirrorDir(input.dest);
  if (!checked.ok) throw new MirrorError(checked.reason);
  const dest = checked.dir;
  const known: Record<string, string> = {};
  const failed: string[] = [];
  let copied = 0;
  for (const f of input.files) {
    if (input.stopping?.()) throw new MirrorError('伺服器要關了');
    if (!OURS.test(f.name)) throw new MirrorError('manifest 裡有不認得的檔名');
    const target = join(dest, f.name);
    let size = -1;
    try { const st = lstatSync(target); if (st.isFile()) size = st.size; } catch { /* 還沒有 */ }
    if (size === f.bytes && (input.known[f.name] === f.sha256 || (await sha256File(target)) === f.sha256)) { known[f.name] = f.sha256; continue; }
    const source = join(input.src, f.name);
    const tmp = join(dest, `.${f.name}.tmp`);
    try {
      if (!existsSync(source)) throw new MirrorError(`找不到要同步的檔 ${f.name}`);
      // 同名的舊暫存檔或別人放的連結先刪掉（刪的是連結本身），再建一個新的：不會順著連結寫到別的地方。
      removeFile(tmp);
      // 不擋主執行緒（月底的檔約 0.5 GB）。
      await copyFile(source, tmp, constants.COPYFILE_EXCL);
      if ((await sha256File(tmp)) !== f.sha256) throw new MirrorError(`複製過去的 ${f.name} 雜湊不對`);
      renameSync(tmp, target);
      known[f.name] = f.sha256;
      copied++;
    } catch (error) {
      try { removeFile(tmp); } catch { /* 留給下一次 */ }
      failed.push(error instanceof MirrorError ? error.message : `複製 ${f.name} 失敗（${codeOf(error)}）`);
    }
  }
  if (failed.length) return { copied, removed: 0, known, failed };
  const manifest = join(dest, 'manifest.json');
  const manifestTmp = join(dest, MANIFEST_TMP);
  try {
    removeFile(manifestTmp);
    writeFileSync(manifestTmp, input.manifestJson, { flag: 'wx' });
    renameSync(manifestTmp, manifest);
  } catch (error) {
    try { removeFile(manifestTmp); } catch { /* 留給下一次 */ }
    return { copied, removed: 0, known, failed: [`寫 manifest.json 失敗（${codeOf(error)}）`] };
  }
  const names = new Set(input.files.map((f) => f.name));
  let removed = 0;
  for (const entry of readdirSync(dest)) {
    const ours = OURS.test(entry) && !names.has(entry) && entry in input.known && !input.keep?.(entry);
    const tmp = OUR_TMP.test(entry);
    if (!ours && !tmp) continue;
    const path = join(dest, entry);
    // 資料檔只刪一般的檔；暫存檔是一般的檔或連結都刪（刪連結本身）。
    if (ours && !isFile(path)) continue;
    try {
      if (!lstatSync(path).isDirectory()) { removeFile(path); if (ours) removed++; }
    } catch {
      // 刪不掉（被別的程式開著）：照樣記著，下一次再刪。
      if (ours) known[entry] = input.known[entry]!;
    }
  }
  // keep 留下的不再記著：之後也不會被當成「自己放的」刪掉（只會被同名的新檔換掉）。
  return { copied, removed, known, failed };
}
