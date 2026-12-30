// K 棒資料模組同步到使用者指定的資料夾（docs/tasks/minute-kbars.md 3.8）：每次上傳之前，manifest 裡的每一個檔先複製一份過去，
// 兩邊的檔名、sha256 與 manifest.json 一樣。
// - 資料夾要已經存在、是絕對路徑、寫得進去，而且不在任何 git 的工作樹裡（真的行情絕對不能進 repo）。經過符號連結、目錄連結點的，
//   先換成真正的位置再判斷（storage/user-dir.ts），之後也寫到真正的位置。
// - 先寫暫存檔（先刪掉同名的舊暫存檔或連結，再用「不存在才建」的方式建）、算過 sha256 對了才改名；最後換上 manifest.json。
// - 只刪這台伺服器上次同步到這個資料夾、現在不在 manifest 裡的檔（known）：第一次同步到一個資料夾不刪任何資料檔（重裝、換資料夾時，
//   原本就在裡面的檔不會被當成多的刪掉）。其他的檔與資料夾不碰。
// - 有一個檔失敗（被別的程式開著、磁碟滿）照樣做其他的檔，但 manifest 與舊檔先不動，回報失敗，下一次再補。
// - 錯誤訊息裡不放路徑（log 與管理通道都會看到）。
// - 刪檔不用 rmSync：Node 23～24 在 Windows 上用 rmSync 刪中文等非 ASCII 路徑的檔，整個程式會直接當掉、不丟錯誤
//   （nodejs/node#56049）。使用者選的資料夾可能是任何文字，一律用 removeFile（unlinkSync）。
import { createHash } from 'node:crypto';
import { copyFile } from 'node:fs/promises';
import { constants, createReadStream, existsSync, lstatSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkUserDir, isFile, removeFile } from '../storage/user-dir.ts';

export { removeFile };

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

const codeOf = (error: unknown) => (error instanceof Error && 'code' in error ? String((error as { code: unknown }).code) : 'unknown');

/** 資料夾能不能用：能用回傳真正的位置，不能用回傳原因（不含路徑）。 */
export const checkMirrorDir = (dir: string) => checkUserDir(dir, '真的行情');

/** 不擋主執行緒（月底的檔約 0.5 GB）。 */
async function copyFrom(src: string, name: string, tmp: string): Promise<void> {
  const source = join(src, name);
  if (!existsSync(source)) throw new MirrorError(`找不到要同步的檔 ${name}`);
  await copyFile(source, tmp, constants.COPYFILE_EXCL);
}

export interface MirrorFile { name: string; sha256: string; bytes: number }

/** 一個檔最多多大：一個月的全市場 1 分 K 約 0.5 GB。 */
const FILE_MAX = 4 * 1024 ** 3;

/** 別處拿來的 manifest.json 列的檔，照套用的順序（完整檔、更新檔、每個月的 1 分 K、除權息公告）；看不懂是 undefined。minute、dividends 是有沒有 1 分 K、除權息公告那一段。 */
export function listedFiles(manifestJson: string): { files: MirrorFile[]; minute: boolean; dividends: boolean } | undefined {
  let manifest: { format?: unknown; full?: MirrorFile; updates?: unknown; minute?: { files?: unknown }; dividends?: { files?: unknown } } | null;
  try { manifest = JSON.parse(manifestJson) as typeof manifest; } catch { return undefined; }
  const minute = manifest?.minute?.files ?? [];
  const dividends = manifest?.dividends?.files ?? [];
  if (manifest?.format !== 'istock-kbars' || !Array.isArray(manifest.updates) || !Array.isArray(minute) || !Array.isArray(dividends)) return undefined;
  const files = [...(manifest.full ? [manifest.full] : []), ...manifest.updates as MirrorFile[], ...minute as MirrorFile[], ...dividends as MirrorFile[]];
  const right = files.every((file) => typeof file?.name === 'string' && OURS.test(file.name) && /^[0-9a-f]{64}$/.test(file.sha256) && Number.isSafeInteger(file.bytes) && file.bytes >= 0 && file.bytes <= FILE_MAX);
  // 同一個檔名列兩次：不知道哪一個是對的。
  if (!right || new Set(files.map((file) => file.name)).size !== files.length) return undefined;
  return { files: files.map(({ name, sha256, bytes }) => ({ name, sha256, bytes })), minute: minute.length > 0, dividends: dividends.length > 0 };
}

/** 清單沒有那一段時（舊版的程式出的），資料夾裡的那些檔一個都不刪。 */
export const keepUnlisted = (listed: { minute: boolean; dividends: boolean }) => (name: string): boolean => (!listed.minute && name.startsWith('kbars-1m-')) || (!listed.dividends && name.startsWith('kbars-dividends'));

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
  /** 檔從哪裡來：一個資料夾，或自己寫好 tmp（還不能存在）的函式。 */
  src: string | ((file: MirrorFile, tmp: string) => Promise<void>); dest: string; files: readonly MirrorFile[]; manifestJson: string; known: Readonly<Record<string, string>>; stopping?: () => boolean;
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
    const tmp = join(dest, `.${f.name}.tmp`);
    try {
      // 同名的舊暫存檔或別人放的連結先刪掉（刪的是連結本身），再建一個新的：不會順著連結寫到別的地方。
      removeFile(tmp);
      if (typeof input.src === 'string') await copyFrom(input.src, f.name, tmp); else await input.src(f, tmp);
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
